#include <inttypes.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bank.h"
#include "donor.h"
#include "matcher.h"
#include "request.h"

enum { GROUPS = 8 };
typedef struct { int units[GROUPS]; } Inventory;
typedef struct {
    int id, coverage, exact, distance_known;
    double distance;
    Inventory compatible;
} BankCandidate;

static int quantity(const char *text) {
    size_t length = strlen(text);
    if (!length || length > 10 || strspn(text, "0123456789") != length) return -1;
    unsigned long value = strtoul(text, NULL, 10);
    return value > INT_MAX ? -1 : (int)value;
}

static int same(const char *a, const char *b) { return !strcmp(a, b); }

static int map_distances(void) {
    char latitude[FIELD_BYTES + 1], longitude[FIELD_BYTES + 1];
    if (!read_field(latitude) || !read_field(longitude)) return 1;
    int origin = bdf_coordinate(latitude, 90) && bdf_coordinate(longitude, 180);
    double lat = strtod(latitude, NULL), lon = strtod(longitude, NULL);
    while (read_field(latitude)) {
        if (!read_field(longitude)) return 1;
        if (!origin || !bdf_coordinate(latitude, 90) || !bdf_coordinate(longitude, 180)) puts("-");
        else printf("%.3f\n", bdf_distance_km(lat, lon, strtod(latitude, NULL), strtod(longitude, NULL)));
    }
    return !feof(stdin);
}

static int read_inventory(Inventory *stock) {
    char text[FIELD_BYTES + 1];
    for (int g = 0; g < GROUPS; g++) {
        if (!read_field(text) || (stock->units[g] = quantity(text)) < 0) return 0;
    }
    return 1;
}

static uint64_t compatible_stock(Inventory *stock, BDFBloodGroup requested) {
    uint64_t total = 0;
    for (int g = 0; g < GROUPS; g++) {
        if (!bdf_red_cell_search_compatible((BDFBloodGroup)g, requested)) stock->units[g] = 0;
        total += (uint64_t)stock->units[g];
    }
    return total;
}

static void show_stock(Inventory stock) {
    for (int g = 0; g < GROUPS; g++) printf("\t%d", stock.units[g]);
    putchar('\n');
}

static int compare_banks(const void *left, const void *right) {
    const BankCandidate *a = left, *b = right;
    if (a->coverage != b->coverage) return a->coverage > b->coverage ? -1 : 1;
    if (a->exact != b->exact) return a->exact > b->exact ? -1 : 1;
    if (a->distance_known != b->distance_known) return a->distance_known ? -1 : 1;
    if (a->distance != b->distance) return a->distance < b->distance ? -1 : 1;
    return (a->id > b->id) - (a->id < b->id);
}

static int bank_rank(void) {
    char fields[4][FIELD_BYTES + 1];
    for (int i = 0; i < 4; i++) if (!read_field(fields[i])) return 1;
    BDFBloodGroup group = bdf_parse_blood_group(fields[0]);
    int remaining = quantity(fields[1]);
    if (group == BDF_INVALID || remaining < 1) return 1;
    int origin_known = bdf_coordinate(fields[2], 90) && bdf_coordinate(fields[3], 180);
    double latitude = strtod(fields[2], NULL), longitude = strtod(fields[3], NULL);
    BankCandidate *banks = NULL;
    size_t count = 0, capacity = 0;
    int result = 1;
    while (read_field(fields[0])) {
        BankCandidate bank = {0};
        bank.id = quantity(fields[0]);
        if (bank.id <= 0 || !read_field(fields[1]) || !read_field(fields[2]) || !read_inventory(&bank.compatible)) goto cleanup;
        uint64_t total = compatible_stock(&bank.compatible, group);
        if (!total) continue;
        bank.coverage = total > (uint64_t)remaining ? remaining : (int)total;
        bank.exact = bank.compatible.units[group] > remaining ? remaining : bank.compatible.units[group];
        bank.distance_known = origin_known && bdf_coordinate(fields[1], 90) && bdf_coordinate(fields[2], 180);
        if (bank.distance_known) bank.distance = bdf_distance_km(latitude, longitude, strtod(fields[1], NULL), strtod(fields[2], NULL));
        if (count == capacity) {
            if (capacity > SIZE_MAX / sizeof *banks / 2) goto cleanup;
            capacity = capacity ? capacity * 2 : 16;
            BankCandidate *grown = realloc(banks, capacity * sizeof *banks);
            if (!grown) goto cleanup;
            banks = grown;
        }
        banks[count++] = bank;
    }
    if (!feof(stdin)) goto cleanup;
    if (count > 1) qsort(banks, count, sizeof *banks, compare_banks);
    for (size_t i = 0; i < count; i++) {
        printf("%d\t", banks[i].id);
        if (banks[i].distance_known) printf("%.3f", banks[i].distance);
        show_stock(banks[i].compatible);
    }
    result = 0;
cleanup:
    free(banks);
    return result;
}

static const char *invitation_status(int requested, int given, int rejected) {
    return rejected ? "rejected" : given >= requested ? "accepted" : given ? "partial" : "pending";
}

static int options(void) {
    char fields[8][FIELD_BYTES + 1];
    while (read_field(fields[0])) {
        for (int i = 1; i < 8; i++) if (!read_field(fields[i])) return 1;
        Inventory stock;
        if (!read_inventory(&stock)) return 1;
        BDFBloodGroup group = bdf_parse_blood_group(fields[0]);
        int requested = quantity(fields[1]), given = quantity(fields[2]), remaining = quantity(fields[7]);
        if (group == BDF_INVALID || requested <= 0 || given < 0 || given > requested || remaining < 0) return 1;
        uint64_t total = compatible_stock(&stock, group);
        int invitation_left = requested - given;
        int limit = remaining < invitation_left ? remaining : invitation_left;
        if (total < (uint64_t)limit) limit = (int)total;
        int open = same(fields[4], "pending") && !same(fields[3], "1") && invitation_left > 0;
        printf("%s\t%d\t%d\t%d", invitation_status(requested, given, same(fields[3], "1")),
               strcmp(fields[5], fields[6]) != 0, open, open ? limit : 0);
        show_stock(stock);
    }
    return feof(stdin) ? 0 : 1;
}

static const char *invitation(char fields[][FIELD_BYTES + 1]) {
    int amount = quantity(fields[3]), remaining = quantity(fields[4]);
    if (!same(fields[0], "hospital") || !same(fields[1], "blood-bank")) return "bank-role";
    if (amount < 1 || amount > 100) return "quantity";
    if (*fields[5]) return quantity(fields[5]) == amount ? "repeat" : "already-invited";
    if (!same(fields[2], "pending")) return "closed";
    if (amount > remaining) return "capacity";
    Inventory stock;
    if (!read_inventory(&stock)) return "invalid";
    return compatible_stock(&stock, bdf_parse_blood_group(fields[6])) ? "ok" : "insufficient-stock";
}

static int valid_key(const char *key) {
    size_t length = strlen(key);
    return length >= 8 && length <= 80 &&
           strspn(key, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") == length;
}

static const char *decide(char fields[][FIELD_BYTES + 1], int accepting) {
    if (!same(fields[0], "hospital") || !same(fields[1], "blood-bank")) return "bank-role";
    if (!accepting && same(fields[6], "1")) return "repeat";
    if (!same(fields[2], "pending")) return "closed";
    int invited = quantity(fields[4]), given = quantity(fields[5]);
    if (same(fields[6], "1") || invited < 1 || given < 0 || given >= invited) return "invitation-closed";
    if (!accepting) return "ok";
    int amount = quantity(fields[9]), available = quantity(fields[10]);
    if (amount < 1) return "quantity";
    if (!valid_key(fields[11])) return "submission-key";
    BDFBloodGroup actual = bdf_parse_blood_group(fields[8]);
    if (actual == BDF_INVALID) return "blood-group";
    if (!bdf_red_cell_search_compatible(actual, bdf_parse_blood_group(fields[7]))) return "incompatible";
    if (amount > quantity(fields[3]) || amount > invited - given) return "capacity";
    if (amount > available) return "insufficient-stock";
    return "ok";
}

static void movement(char fields[][FIELD_BYTES + 1]) {
    int amount = quantity(fields[2]), balance = quantity(fields[3]);
    if (bdf_parse_blood_group(fields[0]) == BDF_INVALID) { puts("blood-group"); return; }
    if (amount < 1 || balance < 0) { puts("quantity"); return; }
    if (!valid_text(fields[4], 1, 240)) { puts("stock-reason"); return; }
    int effective_day = bdf_date_number(fields[5]), today = bdf_date_number(fields[6]);
    if (!effective_day || !today || effective_day > today) { puts("stock-date"); return; }
    if (effective_day < bdf_date_number(fields[7])) { puts("stock-chronology"); return; }
    if (same(fields[1], "add")) {
        if (amount > INT_MAX - balance) { puts("stock-overflow"); return; }
    } else if (same(fields[1], "remove")) {
        if (amount > balance) { puts("insufficient-stock"); return; }
        amount = -amount;
    } else { puts("stock-direction"); return; }
    printf("ok\t%d\t%d\n", amount, balance + amount);
}

int bank_command(const char *command) {
    if (same(command, "map-distances")) return map_distances();
    if (same(command, "bank-rank")) return bank_rank();
    if (same(command, "bank-options")) return options();
    int move = same(command, "bank-movement"), invite = same(command, "bank-invite");
    int accept = same(command, "bank-transfer"), reject = same(command, "bank-reject");
    int replay = same(command, "bank-replay"), key = same(command, "bank-key");
    int location = same(command, "bank-location"), credit = same(command, "bank-credit-source");
    int group = same(command, "bank-group");
    if (!move && !invite && !accept && !reject && !replay && !key && !location && !credit && !group) return -1;
    char fields[12][FIELD_BYTES + 1];
    int count = accept ? 12 : move ? 8 : invite || reject ? 7 : replay ? 4 : location ? 2 : 1;
    for (int i = 0; i < count; i++) if (!read_field(fields[i])) return 1;
    if (move) movement(fields);
    else if (invite) puts(invitation(fields));
    else if (accept || reject) puts(decide(fields, accept));
    else if (key) puts(valid_key(fields[0]) ? "ok" : "submission-key");
    else if (replay) puts(same(fields[0], fields[2]) && quantity(fields[1]) == quantity(fields[3]) ? "repeat" : "submission-conflict");
    else if (credit) puts(same(fields[0], "blood-bank") ? "credit" : "skip");
    else if (group) puts(bdf_parse_blood_group(fields[0]) == BDF_INVALID ? "blood-group" : "ok");
    else puts((!*fields[0] && !*fields[1]) || (bdf_coordinate(fields[0], 90) && bdf_coordinate(fields[1], 180)) ? "ok" : "coordinates");
    return 0;
}
