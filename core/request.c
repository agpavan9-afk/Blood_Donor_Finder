#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <limits.h>
#include <errno.h>

#include "donor.h"
#include "matcher.h"
#include "request.h"

typedef struct { int required, fulfilled, unlimited, withdrawn, closed; } RequestProgress;

static int number(const char *text, int maximum) {
    size_t length = strlen(text);
    if (!length || length > 10 || strspn(text, "0123456789") != length) return -1;
    errno = 0;
    long value = strtol(text, NULL, 10);
    return errno || value > maximum ? -1 : (int)value;
}

static int units(const char *text) { return number(text, 100); }
static int yes(const char *text) { return !strcmp(text, "1"); }

static int valid_id(const char *text) { return number(text, INT_MAX) > 0; }

static RequestProgress progress(const char *required, const char *fulfilled, const char *withdrawn, const char *closed) {
    return (RequestProgress){number(required, INT_MAX), number(fulfilled, INT_MAX), !*required, yes(withdrawn), yes(closed)};
}

static const char *status(RequestProgress p) {
    if (p.fulfilled < 0 || (!p.unlimited && (p.required < 1 || p.fulfilled > p.required))) return "invalid";
    if (p.withdrawn) return "withdrawn";
    if (p.closed) return "closed";
    return !p.unlimited && p.fulfilled == p.required ? "fulfilled" : "pending";
}

int bdf_coordinate(const char *text, double bound) {
    char *end;
    double value = strtod(text, &end);
    return *text && end != text && !*end && strspn(text, "0123456789.+-eE") == strlen(text) &&
           isfinite(value) && value >= -bound && value <= bound;
}

static const char *form(char f[][FIELD_BYTES + 1], const char **purpose_out, const char **urgency_out) {
    const char *legacy = f[2];
    if (*legacy && strcmp(legacy, "routine") && strcmp(legacy, "urgent") && strcmp(legacy, "emergency")) return "urgency";
    const char *purpose = *f[6] ? f[6] : *legacy ? (!strcmp(legacy, "routine") ? "normal" : "emergency")
                          : *f[10] ? f[10] : "normal";
    int camp = !strcmp(purpose, "camp"), emergency = !strcmp(purpose, "emergency");
    if (!camp && !emergency && strcmp(purpose, "normal")) return "purpose";
    if (bdf_parse_blood_group(f[0]) == BDF_INVALID && !(camp && !strcmp(f[0], "ALL"))) return "blood-group";
    int unlimited = !*f[1], needed = units(f[1]);
    if ((unlimited && !camp) || (!unlimited && needed < 1)) return "units";
    if (strcmp(f[3], "general") && strcmp(f[3], "targeted")) return "audience";
    if (camp && strcmp(f[3], "general")) return "invitation-purpose";
    if ((*f[4] || *f[5]) && (!bdf_coordinate(f[4], 90) || !bdf_coordinate(f[5], 180))) return "coordinates";
    if (*f[9]) {
        if (strcmp(f[9], "pending")) return "closed";
        int collected = number(f[8], INT_MAX);
        if ((!unlimited && needed < collected) || (collected && strcmp(f[0], f[7])) ||
            ((collected || yes(f[12])) && strcmp(purpose, f[10]))) return "contributions-exist";
    }
    *purpose_out = purpose;
    *urgency_out = *legacy && !*f[6] ? legacy : !*f[6] && *f[11] ? f[11] : emergency ? "emergency" : "routine";
    return "ok";
}

static int states(void) {
    char f[6][FIELD_BYTES + 1];
    while (read_field(f[0])) {
        for (int i = 1; i < 6; i++) if (!read_field(f[i])) return 1;
        RequestProgress p = progress(f[0], f[1], f[2], f[3]);
        const char *state = status(p);
        int today = bdf_date_number(f[4]), activity = bdf_date_number(f[5]);
        if (!strcmp(state, "pending") && today < activity) state = "scheduled";
        printf("%s\t", state);
        if (!p.unlimited) printf("%d", p.required - p.fulfilled);
        putchar('\n');
    }
    return feof(stdin) ? 0 : 1;
}

static int screens(void) {
    char f[17][FIELD_BYTES + 1];
    while (read_field(f[0])) {
        for (int i = 1; i < 17; i++) if (!read_field(f[i])) return 1;
        BDFBloodGroup group = !strcmp(f[0], "ALL") ? BDF_ALL_GROUPS : bdf_parse_blood_group(f[0]);
        int compatible = bdf_request_group_compatible(bdf_parse_blood_group(f[1]), group);
        int targeted = yes(f[13]), responded = *f[14] != '\0';
        int open = !strcmp(f[11], "pending");
        int visible = targeted || responded || (open && compatible && !strcmp(f[12], "general"));
        const char *eligibility = donor_eligibility(f[2], f[3], f[4], f[5], f[6]);
        const char *gate = !open ? "closed" : yes(f[10]) ? "already-contributed" : !compatible ? "incompatible" :
                           !yes(f[9]) ? "inactive" : !yes(f[7]) ? "unverified" :
                           strcmp(eligibility, "ok") ? eligibility :
                           !bdf_effective_availability(f[8], eligibility) ? "unavailable" : "ok";
        printf("%s\t%s\t%d\n", !visible ? "hidden" : (responded || !open) ? "history" : "offer", gate,
               visible && strcmp(f[15], f[16]) != 0);
    }
    return feof(stdin) ? 0 : 1;
}

static const char *decision(char f[][FIELD_BYTES + 1]) {
    int accept = !strcmp(f[0], "accepted");
    if (!accept && strcmp(f[0], "rejected") && strcmp(f[0], "ignored")) return "decision";
    if (*f[1]) return !strcmp(f[0], f[1]) ? "repeat" : "already-responded";
    if (strcmp(f[2], "offer")) return !strcmp(f[3], "closed") ? "closed" : "not-invited";
    if (accept) return f[3];
    if (!strcmp(f[0], "ignored") && yes(f[4])) return "decision";
    return "ok";
}

int request_command(const char *command) {
    if (!strcmp(command, "request-states")) return states();
    if (!strcmp(command, "request-screens")) return screens();
    int form_command = !strcmp(command, "request-form");
    int response = !strcmp(command, "request-decision");
    int linked = !strcmp(command, "request-donation-correction");
    int limit = !strcmp(command, "request-limit");
    int invitation = !strcmp(command, "request-invite");
    int invitation_kind = !strcmp(command, "request-invitation-kind");
    int finish = !strcmp(command, "request-finish");
    int confirm = !strcmp(command, "admin-delete-confirm");
    int reconcile = !strcmp(command, "admin-donation-reconcile");
    int identifier = !strcmp(command, "request-id");
    if (!form_command && !response && !linked && !limit && !invitation && !identifier &&
        !invitation_kind && !finish && !confirm && !reconcile) return -1;
    char f[13][FIELD_BYTES + 1];
    for (int i = 0; i < (form_command ? 13 : response || reconcile ? 5 : invitation ? 4 : linked || invitation_kind || finish ? 3 : confirm ? 2 : 1); i++)
        if (!read_field(f[i])) return 1;
    if (form_command) {
        const char *purpose = NULL, *urgency = NULL;
        const char *result = form(f, &purpose, &urgency);
        if (!strcmp(result, "ok")) printf("ok\t%s\t%s\n", purpose, urgency);
        else puts(result);
    }
    else if (response) puts(decision(f));
    else if (linked) puts(yes(f[0]) && strcmp(f[1], f[2]) ? "linked-donation" : "ok");
    else if (invitation) puts(strcmp(f[0], "pending") ? "closed" : yes(f[1]) ? "repeat" :
                              *f[2] ? "already-responded" : f[3]);
    else if (invitation_kind) {
        int emergency = !strcmp(f[0], "emergency"), normal = !strcmp(f[0], "normal");
        puts((!strcmp(f[1], "donor") && (emergency || normal)) ||
             (!strcmp(f[1], "bank") && emergency && !strcmp(f[2], "hospital")) ? "ok" : "invitation-purpose");
    } else if (finish) {
        puts(strcmp(f[0], "pending") ? "closed" :
             !strcmp(f[1], "withdraw") || (!strcmp(f[1], "close") && !strcmp(f[2], "camp")) ? "ok" : "purpose");
    }
    else if (identifier) puts(valid_id(f[0]) ? "ok" : "id");
    else if (confirm) puts(!valid_id(f[0]) ? "id" : !strcmp(f[0], f[1]) ? "ok" : "confirm");
    else if (reconcile) {
        int collected = number(f[0], INT_MAX);
        int linked_units = number(f[2], INT_MAX);
        int today = bdf_date_number(f[3]), activity = bdf_date_number(f[4]);
        if (strcmp(f[1], "donor") || linked_units != 1 || collected < linked_units) puts("history-conflict");
        else if (!today || today < activity) puts("chronology");
        else printf("ok\t%d\n", collected - linked_units);
    }
    else {
        int maximum = *f[0] ? units(f[0]) * 3 : 30;
        printf("%d\n", maximum < 5 ? 5 : maximum);
    }
    return 0;
}
