#include <stdio.h>
#include <string.h>
#include <ctype.h>
#include <time.h>

#include "donor.h"
#include "matcher.h"

typedef struct { int year, month, day; } Date;
typedef struct { int interval, today, born; Date now, birth; } Policy;
typedef struct { int known, restricted, next, wait; } Eligibility;

static int leap(int year) { return year % 4 == 0 && (year % 100 != 0 || year % 400 == 0); }

static int month_days(int month, int year) {
    static const int days[] = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };
    return days[month - 1] + (month == 2 && leap(year));
}

static int year_start(int year) {
    int prior = year - 1;
    return prior * 365 + prior / 4 - prior / 100 + prior / 400;
}

static int date_number(const char *text, Date *date) {
    if (strlen(text) != 10 || text[4] != '-' || text[7] != '-') return 0;
    for (int i = 0; i < 10; i++)
        if (i != 4 && i != 7 && (text[i] < '0' || text[i] > '9')) return 0;
    Date d;
    if (sscanf(text, "%4d-%2d-%2d", &d.year, &d.month, &d.day) != 3 ||
        d.year < 1 || d.month < 1 || d.month > 12 || d.day < 1 || d.day > month_days(d.month, d.year)) return 0;
    int ordinal = year_start(d.year) + d.day;
    for (int month = 1; month < d.month; month++) ordinal += month_days(month, d.year);
    if (date) *date = d;
    return ordinal;
}

int bdf_date_number(const char *text) { return date_number(text, NULL); }

static int application_date(void) {
    char custom[FIELD_BYTES + 1];
    if (!read_field(custom)) return 1;
    if (*custom && !bdf_date_number(custom)) { puts("invalid"); return 0; }
    time_t now = time(NULL);
    if (now == (time_t)-1) return 1;
    /* India Standard Time has a fixed UTC+05:30 offset. */
    now += 5 * 3600 + 30 * 60;
    struct tm *local = gmtime(&now);
    char today[11];
    if (!local || !strftime(today, sizeof today, "%Y-%m-%d", local)) return 1;
    printf("%s\t%s\n", *custom ? custom : today, today);
    return 0;
}

static void print_date(int ordinal) {
    if (ordinal < 1 || ordinal > year_start(10000)) return;
    int low = 1, high = 10000;
    while (high - low > 1) {
        int middle = (high + low) / 2;
        if (ordinal > year_start(middle)) low = middle;
        else high = middle;
    }
    int day = ordinal - year_start(low), month = 1;
    while (day > month_days(month, low)) day -= month_days(month++, low);
    printf("%04d-%02d-%02d", low, month, day);
}

static Policy policy(const char *now, const char *gender, const char *birth) {
    Policy p = {0};
    p.today = date_number(now, &p.now);
    p.born = date_number(birth, &p.birth);
    if (!strcmp(gender, "male")) p.interval = 90;
    else if (!strcmp(gender, "female")) p.interval = 120;
    return p;
}

static int valid_policy(Policy p) {
    return p.interval && p.born && p.today && p.born <= p.today;
}

static Eligibility evaluate(Policy p, const char *last_date, const char *restriction) {
    int last = date_number(last_date, NULL);
    int known = valid_policy(p) && (!*last_date || (last >= p.born && last <= p.today));
    int next = known ? (last ? last + p.interval : p.today) : 0;
    return (Eligibility){known, *restriction != '\0', next, next > p.today ? next - p.today : 0};
}

const char *donor_eligibility(const char *today, const char *gender, const char *birth_date,
                              const char *last_donation, const char *restriction) {
    Eligibility e = evaluate(policy(today, gender, birth_date), last_donation, restriction);
    return e.restricted ? "restricted" : !e.known ? "incomplete" : e.wait ? "interval" : "ok";
}

int bdf_effective_availability(const char *preference, const char *eligibility) {
    return !strcmp(preference, "1") && !strcmp(eligibility, "ok");
}

static int contains(const char *haystack, const char *needle) {
    if (!*needle) return 1;
    for (; *haystack; haystack++) {
        size_t i = 0;
        while (needle[i] && haystack[i] &&
               tolower((unsigned char)needle[i]) == tolower((unsigned char)haystack[i])) i++;
        if (!needle[i]) return 1;
    }
    return 0;
}

static int summaries(void) {
    char query[FIELD_BYTES + 1], fields[9][FIELD_BYTES + 1];
    if (!read_field(query)) return 1;
    for (;;) {
        if (!read_field(fields[0])) return feof(stdin) ? 0 : 1;
        for (size_t i = 1; i < sizeof fields / sizeof *fields; i++)
            if (!read_field(fields[i])) return 1;
        int match = contains(fields[5], query) || contains(fields[6], query) || contains(fields[7], query);
        Policy p = policy(fields[0], fields[1], fields[2]);
        Eligibility e = evaluate(p, fields[3], fields[4]);
        printf("%d\t", match);
        if (p.born && p.today >= p.born) {
            int before_birthday = p.now.month < p.birth.month ||
                                  (p.now.month == p.birth.month && p.now.day < p.birth.day);
            printf("%d", p.now.year - p.birth.year - before_birthday);
        }
        printf("\t%s\t%d\t", e.restricted || e.wait ? "ineligible" : !e.known ? "unknown" : "eligible", e.wait);
        print_date(e.next);
        printf("\t%s\t%s\t%d\n", !e.known ? "incomplete" : e.wait ? "interval" : "", e.restricted ? "restricted" : "",
               bdf_effective_availability(fields[8], e.known && !e.restricted && !e.wait ? "ok" : ""));
    }
}

/* The storage adapter supplies ascending dates, excluding the record being corrected. */
static int history(void) {
    char fields[5][FIELD_BYTES + 1], text[FIELD_BYTES + 1];
    for (size_t i = 0; i < sizeof fields / sizeof *fields; i++)
        if (!read_field(fields[i])) return 1;
    Policy p = policy(fields[0], fields[1], fields[2]);
    int candidate = date_number(fields[3], NULL);
    int checking_profile = !strcmp(fields[4], "profile");
    int appending = !strcmp(fields[4], "append");
    int previous = 0, inserted = checking_profile;
    const char *error = NULL;
    if (checking_profile) {
        char old_gender[FIELD_BYTES + 1], old_birth[FIELD_BYTES + 1];
        if (!read_field(old_gender) || !read_field(old_birth)) return 1;
        if (!strcmp(old_gender, fields[1]) && !strcmp(old_birth, fields[2])) {
            puts("ok");
            return 0;
        }
    }
    while (!error && read_field(text)) {
        int date = date_number(text, NULL);
        if (!valid_policy(p)) { error = "incomplete"; break; }
        if (!date || date < p.born || date > p.today || (previous && date - previous < p.interval)) {
            error = "history-conflict"; break;
        }
        if (!inserted && date == candidate) { error = "duplicate-date"; break; }
        if (!inserted && date > candidate) {
            if (appending) { error = "chronology"; break; }
            if (date - candidate < p.interval || (previous && candidate - previous < p.interval)) {
                error = "interval"; break;
            }
            inserted = 1;
        }
        previous = date;
    }
    if (!checking_profile) {
        if (!valid_policy(p)) error = "incomplete";
        else if (!candidate || candidate < p.born) error = "invalid-date";
        else if (candidate > p.today) error = "future-date";
        else if (!error && !inserted && previous && candidate - previous < p.interval) error = "interval";
    }
    puts(error ? error : "ok");
    return 0;
}

static int optional_text(const char *value, size_t max) {
    return !*value || valid_text(value, 1, max);
}

static int valid_mobile(const char *mobile) {
    if (!*mobile) return 1;
    if (*mobile == '+') mobile++;
    size_t digits = strspn(mobile, "0123456789");
    return digits >= 7 && digits <= 15 && mobile[digits] == '\0';
}

static int valid_email(const char *email) {
    if (!*email) return 1;
    const char *at = strchr(email, '@');
    if (!at || at == email || strlen(email) > 254 || strchr(at + 1, '@')) return 0;
    const char *domain = at + 1;
    const char *dot = strrchr(domain, '.');
    if (!dot || dot == domain || !dot[1] || *domain == '-' || dot[-1] == '-' || dot[1] == '-') return 0;
    if (*email == '.' || at[-1] == '.' || strstr(email, "..")) return 0;
    for (const char *p = email; p < at; p++)
        if (!isalnum((unsigned char)*p) && !strchr("._+-", *p)) return 0;
    for (const char *p = domain; *p; p++)
        if (!isalnum((unsigned char)*p) && !strchr(".-", *p)) return 0;
    return email[strlen(email) - 1] != '-';
}

int donor_command(const char *command) {
    if (!strcmp(command, "application-date")) return application_date();
    if (!strcmp(command, "donor-summary")) return summaries();
    if (!strcmp(command, "donor-history")) return history();
    if (!strcmp(command, "donor-decision")) {
        char decision[FIELD_BYTES + 1], status[FIELD_BYTES + 1];
        char base[FIELD_BYTES + 1], current[FIELD_BYTES + 1];
        if (!read_field(decision) || !read_field(status) || !read_field(base) || !read_field(current)) return 1;
        if (strcmp(decision, "accepted") && strcmp(decision, "rejected")) puts("decision");
        else if (strcmp(status, "pending") || (!strcmp(decision, "accepted") && strcmp(base, current))) puts("stale");
        else puts("ok");
        return 0;
    }
    int contact = !strcmp(command, "donor-contact");
    int identity = !strcmp(command, "donor-identity");
    int restriction = !strcmp(command, "donor-restriction");
    int flag = !strcmp(command, "donor-flag");
    if (!contact && !identity && !restriction && !flag) return -1;
    int count = contact ? 3 : identity ? 7 : 1;
    char fields[7][FIELD_BYTES + 1];
    for (int i = 0; i < count; i++) if (!read_field(fields[i])) return 1;
    if (contact) {
        puts(!optional_text(fields[0], 240) ? "address" :
             !valid_mobile(fields[1]) ? "mobile" : !valid_email(fields[2]) ? "email" : "ok");
    } else if (identity) {
        int group_found = 0;
        for (int g = BDF_O_NEG; g <= BDF_AB_POS; g++)
            if (!strcmp(fields[2], bdf_blood_group_name((BDFBloodGroup)g))) group_found = 1;
        Policy p = policy(fields[5], fields[3], fields[4]);
        int incomplete_allowed = !strcmp(fields[6], "optional") && !*fields[3] && !*fields[4];
        puts(!valid_text(fields[0], 1, 100) || !valid_text(fields[1], 1, 80) ? "profile" :
             !group_found ? "blood-group" : !valid_policy(p) && !incomplete_allowed ? "incomplete" : "ok");
    } else if (restriction) puts(optional_text(fields[0], 240) ? "ok" : "restriction");
    else puts(!strcmp(fields[0], "0") || !strcmp(fields[0], "1") ? "ok" : "flag");
    return 0;
}
