#include "matcher.h"
#include "donor.h"
#include "request.h"
#include "bank.h"

#include <stdio.h>
#include <string.h>

#ifdef _WIN32
#include <windows.h>
#include <wchar.h>
#else
#include <openssl/evp.h>
#include <openssl/rand.h>
#endif

#define SALT_BYTES 16
#define KEY_BYTES 32
#define ITERATIONS 600000
#define VERIFIER_CHARS ((SALT_BYTES + KEY_BYTES) * 2 + 1)

typedef enum { UNKNOWN, DONOR, HOSPITAL, BLOOD_BANK, ADMIN } Role;

static const char *const roles[] = { "", "donor", "hospital", "blood-bank", "admin" };
static const char demo_password[] = "BloodLinkDemo!2026";

#ifdef _WIN32
/* Load the system provider at runtime for MinGW releases that predate bcrypt.h. */
typedef LONG (WINAPI *OpenProvider)(PVOID *, LPCWSTR, LPCWSTR, ULONG);
typedef LONG (WINAPI *DeriveKey)(PVOID, PUCHAR, ULONG, PUCHAR, ULONG, ULONGLONG, PUCHAR, ULONG, ULONG);
typedef LONG (WINAPI *CloseProvider)(PVOID, ULONG);
typedef LONG (WINAPI *RandomBytes)(PVOID, PUCHAR, ULONG, ULONG);

static HMODULE crypto;

static int load_crypto(void) {
    if (crypto) return 1;
    WCHAR filename[MAX_PATH];
    UINT length = GetSystemDirectoryW(filename, MAX_PATH);
    if (!length || length > MAX_PATH - 12) return 0;
    wcscpy(filename + length, L"\\bcrypt.dll");
    crypto = LoadLibraryW(filename);
    return crypto != NULL;
}

static int random_bytes(unsigned char *bytes, int size) {
    if (!load_crypto()) return 0;
    FARPROC proc = GetProcAddress(crypto, "BCryptGenRandom");
    RandomBytes random;
    memcpy(&random, &proc, sizeof random);
    return random && random(NULL, bytes, (ULONG)size, 2) == 0;
}

static int derive_key(const char *password, unsigned char *salt, unsigned char *key) {
    if (!load_crypto()) return 0;
    FARPROC proc = GetProcAddress(crypto, "BCryptOpenAlgorithmProvider");
    OpenProvider open;
    memcpy(&open, &proc, sizeof open);
    proc = GetProcAddress(crypto, "BCryptDeriveKeyPBKDF2");
    DeriveKey derive;
    memcpy(&derive, &proc, sizeof derive);
    proc = GetProcAddress(crypto, "BCryptCloseAlgorithmProvider");
    CloseProvider close;
    memcpy(&close, &proc, sizeof close);
    PVOID provider = NULL;
    if (!open || !derive || !close || open(&provider, L"SHA256", NULL, 8) != 0) return 0;
    LONG result = derive(provider, (PUCHAR)password, (ULONG)strlen(password),
                         salt, SALT_BYTES, ITERATIONS, key, KEY_BYTES, 0);
    close(provider, 0);
    return result == 0;
}
#else
static int random_bytes(unsigned char *bytes, int size) {
    return RAND_bytes(bytes, size) == 1;
}

static int derive_key(const char *password, unsigned char *salt, unsigned char *key) {
    return PKCS5_PBKDF2_HMAC(password, (int)strlen(password), salt, SALT_BYTES,
                             ITERATIONS, EVP_sha256(), KEY_BYTES, key) == 1;
}
#endif

static int digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static int decode_hex(const char *hex, unsigned char *bytes, size_t size) {
    for (size_t i = 0; i < size; ++i) {
        int high = digit(hex[2 * i]);
        int low = digit(hex[2 * i + 1]);
        if (high < 0 || low < 0) return 0;
        bytes[i] = (unsigned char)(high * 16 + low);
    }
    return 1;
}

static void print_hex(const unsigned char *bytes, size_t size) {
    for (size_t i = 0; i < size; ++i) printf("%02x", (unsigned int)bytes[i]);
}

static int write_verifier(const char *password) {
    unsigned char salt[SALT_BYTES], key[KEY_BYTES];
    if (!random_bytes(salt, SALT_BYTES) || !derive_key(password, salt, key)) return 1;
    print_hex(salt, sizeof salt);
    putchar(':');
    print_hex(key, sizeof key);
    putchar('\n');
    return 0;
}

/* Always derive a key, including for an unknown account. */
static int verify(const char *password, const char *verifier) {
    unsigned char salt[SALT_BYTES] = {0}, expected[KEY_BYTES] = {0}, key[KEY_BYTES];
    int valid = strlen(verifier) == VERIFIER_CHARS && verifier[SALT_BYTES * 2] == ':' &&
                decode_hex(verifier, salt, SALT_BYTES) &&
                decode_hex(verifier + SALT_BYTES * 2 + 1, expected, KEY_BYTES);
    if (!derive_key(password, salt, key)) return -1;
    volatile unsigned int difference = 0;
    for (size_t i = 0; i < sizeof key; ++i) difference |= key[i] ^ expected[i];
    return valid && difference == 0;
}

int read_field(char output[FIELD_BYTES + 1]) {
    char line[FIELD_BYTES * 2 + 2];
    if (!fgets(line, sizeof line, stdin)) return 0;
    size_t len = strcspn(line, "\n");
    if (line[len] != '\n' || len % 2 || !decode_hex(line, (unsigned char *)output, len / 2)) return 0;
    if (memchr(output, '\0', len / 2)) return 0;
    output[len / 2] = '\0';
    return 1;
}

static Role parse_role(const char *value) {
    for (Role role = DONOR; role <= ADMIN; role++)
        if (!strcmp(value, roles[role])) return role;
    return UNKNOWN;
}

static int is_page(const char *page, Role role) {
    if (!strcmp(page, "donor")) return role == DONOR || role == ADMIN;
    if (!strcmp(page, "organization")) return role == HOSPITAL || role == BLOOD_BANK || role == ADMIN;
    return 0;
}

static int permitted(Role role, const char *action, const char *owner, const char *target) {
    if (role == UNKNOWN) return 0;
    if (!strcmp(action, "session")) return 1;
    if (!strcmp(action, "application-date-write")) return 1;
    if (!strcmp(action, "dashboard")) return !strcmp(roles[role], target);
    if (!strcmp(action, "admin")) return role == ADMIN;
    if (!strcmp(action, "location")) return role == DONOR || role == HOSPITAL || role == BLOOD_BANK;
    if (!strcmp(action, "map-directory")) return role == DONOR;
    if (!strcmp(action, "institution-directory"))
        return (role == HOSPITAL && !strcmp(target, "blood-bank")) || (role == BLOOD_BANK && !strcmp(target, "hospital"));
    if (!strcmp(action, "hospital")) return role == HOSPITAL;
    if (!strcmp(action, "hospital-record")) return role == HOSPITAL && *owner && !strcmp(owner, target);
    if (!strcmp(action, "directory")) return role == HOSPITAL || role == DONOR;
    if (!strcmp(action, "donor-profile")) return role == HOSPITAL || (role == DONOR && *owner && !strcmp(owner, target));
    int institution = role == HOSPITAL || role == BLOOD_BANK;
    int own_donor = role == DONOR && *owner && !strcmp(owner, target);
    if (!strcmp(action, "maintenance")) return institution || role == ADMIN;
    if (!strcmp(action, "institution-self")) return institution;
    if (!strcmp(action, "account-password")) return institution || role == DONOR;
    if (!strcmp(action, "request-institution")) return institution;
    if (!strcmp(action, "request-management")) return institution || role == ADMIN;
    if (!strcmp(action, "request-owner")) return institution && *owner && !strcmp(owner, target);
    if (!strcmp(action, "request-donor")) return role == DONOR && *owner;
    if (!strcmp(action, "bank-inventory")) return role == BLOOD_BANK;
    if (!strcmp(action, "bank-hospital")) return role == HOSPITAL;
    if (!strcmp(action, "donor-record")) return institution || own_donor || role == ADMIN;
    if (!strcmp(action, "donor-self")) return own_donor;
    return 0;
}

static int ascii_alnum(unsigned char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
}

static int valid_username(const char *name) {
    size_t len = strlen(name);
    if (len < 3 || len > 32 || !ascii_alnum((unsigned char)name[0])) return 0;
    for (size_t i = 1; i < len; ++i)
        if (!ascii_alnum((unsigned char)name[i]) && !strchr("._-", name[i])) return 0;
    return 1;
}

int valid_text(const char *text, size_t min, size_t max) {
    size_t len = strlen(text);
    if (len < min || len > max) return 0;
    int nonspace = 0;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)text[i];
        if (c < 32 || c == 127) return 0;
        if (c != ' ') nonspace = 1;
    }
    return nonspace;
}

static int reserved_admin(const char *name) {
    if (strlen(name) != 5) return 0;
    for (size_t i = 0; i < 5; ++i) {
        char c = name[i];
        if (c >= 'A' && c <= 'Z') c = (char)(c + ('a' - 'A'));
        if (c != "admin"[i]) return 0;
    }
    return 1;
}

static const char *registration_error(char fields[][FIELD_BYTES + 1]) {
    if (!valid_username(fields[0])) return "username";
    if (reserved_admin(fields[0])) return "reserved";
    if (!valid_text(fields[1], 12, 128)) return "password";
    if (!valid_text(fields[2], 1, 100) || !valid_text(fields[4], 1, 80)) return "profile";
    for (int group = BDF_O_NEG; group <= BDF_AB_POS; ++group)
        if (!strcmp(fields[3], bdf_blood_group_name((BDFBloodGroup)group))) return NULL;
    return "blood-group";
}

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    const char *command = argv[1];
    char fields[6][FIELD_BYTES + 1];
    int count;
    if (!strcmp(command, "hash")) count = 1;
    else if (!strcmp(command, "institution-profile")) count = 2;
    else if (!strcmp(command, "demo")) count = 4;
    else if (!strcmp(command, "admin-state") || !strcmp(command, "admin-target")) count = 3;
    else if (!strcmp(command, "admin-password") || !strcmp(command, "admin-note") || !strcmp(command, "institution-website")) count = 1;
    else if (!strcmp(command, "account-name")) count = 1;
    else if (!strcmp(command, "change-password")) count = 3;
    else if (!strcmp(command, "register")) count = 5;
    else if (!strcmp(command, "login") || !strcmp(command, "access")) count = 6;
    else {
        int result = request_command(command);
        if (result < 0) result = donor_command(command);
        if (result < 0) result = bank_command(command);
        return result < 0 ? 1 : result;
    }

    for (int i = 0; i < count; ++i) {
        if (!read_field(fields[i])) {
            if (!strcmp(command, "register")) puts("invalid");
            else if (!strcmp(command, "login")) puts("denied");
            else if (!strcmp(command, "demo") && i == 3) { fields[i][0] = '\0'; continue; }
            else return 1;
            return 0;
        }
    }

    if (!strcmp(command, "hash")) return write_verifier(*fields[0] ? fields[0] : demo_password);
    if (!strcmp(command, "admin-password")) {
        if (valid_text(fields[0], 12, 128)) return write_verifier(fields[0]);
        puts("password");
        return 0;
    }
    if (!strcmp(command, "admin-note")) {
        puts(valid_text(fields[0], 1, 240) ? "ok" : "invalid");
        return 0;
    }
    if (!strcmp(command, "institution-website")) {
        const char *url = fields[0];
        puts(!*url || (!strncmp(url, "https://", 8) && valid_text(url, 12, 240) &&
                      !strpbrk(url, " \\<>\042\047@")) ? "ok" : "invalid");
        return 0;
    }
    if (!strcmp(command, "account-name")) {
        puts(valid_username(fields[0]) && !reserved_admin(fields[0]) ? "ok" : "username");
        return 0;
    }
    if (!strcmp(command, "admin-state") || !strcmp(command, "admin-target")) {
        Role target = parse_role(fields[0]);
        int mutable = target == DONOR || target == HOSPITAL || target == BLOOD_BANK;
        if (!strcmp(command, "admin-target")) {
            puts(mutable && (!*fields[1] || target == parse_role(fields[1])) && strcmp(fields[2], "1") ? "ok" : "denied");
        } else {
            puts(mutable && strcmp(fields[2], "1") &&
                 (!strcmp(fields[1], "deactivate") || !strcmp(fields[1], "restore")) ? "ok" : "denied");
        }
        return 0;
    }
    if (!strcmp(command, "change-password")) {
        if (!valid_text(fields[1], 12, 128)) { puts("password"); return 0; }
        int result = verify(fields[0], fields[2]);
        if (result < 0) return 1;
        if (!result) { puts("current-password"); return 0; }
        return write_verifier(fields[1]);
    }
    if (!strcmp(command, "institution-profile")) {
        puts(!valid_username(fields[0]) ? "username" : reserved_admin(fields[0]) ? "reserved" :
             !valid_text(fields[1], 1, 100) ? "institution" : "ok");
        return 0;
    }
    if (!strcmp(command, "register")) {
        const char *error = registration_error(fields);
        if (!error) return write_verifier(fields[1]);
        puts(error);
        return 0;
    }
    if (!strcmp(command, "demo")) {
        if (strcmp(fields[1], "1")) { puts(""); return 0; }
        char candidate[64];
        const char *known = NULL;
        if (*fields[2]) {
            if (!valid_username(fields[2])) { puts(""); return 0; }
            snprintf(candidate, sizeof candidate, "Bengaluru-%s-26!", fields[2]);
            known = candidate;
        } else if (valid_username(fields[3])) {
            /* Demo accounts created without a demo_key use their username-derived demo password. */
            snprintf(candidate, sizeof candidate, "Bengaluru-%s-26!", fields[3]);
            known = candidate;
        }
        int result = known ? verify(known, fields[0]) : 0;
        if (result < 0) return 1;
        if (!result && !*fields[2]) {
            int legacy = verify(demo_password, fields[0]);
            if (legacy < 0) return 1;
            if (legacy) { known = demo_password; result = 1; }
        }
        /* Admin's known local password is deliberately omitted from the public lists. */
        puts(result ? known : "");
        return 0;
    }
    if (!strcmp(command, "access")) {
        int active = strcmp(fields[1], "1") || !strcmp(fields[2], "1");
        int demo_write = !strcmp(fields[3], "application-date-write");
        puts(active && (!demo_write || !strcmp(fields[2], "1")) &&
             permitted(parse_role(fields[0]), fields[3], fields[4], fields[5]) ? "allowed" : "denied");
        return 0;
    }

    int authenticated = verify(fields[0], fields[1]);
    if (authenticated < 0) return 1;
    if (!authenticated || (!strcmp(fields[4], "1") && strcmp(fields[5], "1")) ||
        !is_page(fields[2], parse_role(fields[3]))) {
        puts("denied");
        return 0;
    }
    unsigned char token[KEY_BYTES];
    if (!random_bytes(token, sizeof token)) return 1;
    print_hex(token, sizeof token);
    putchar('\n');
    return 0;
}
