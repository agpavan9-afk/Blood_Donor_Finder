#include "matcher.h"

#include <ctype.h>
#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LINE_SIZE 1024
#define MAX_CANDIDATES 1000000

/* Returns 1 for a complete line, 0 for EOF, and -1 for an overlong/read error. */
static int read_input_line(char *line, size_t size) {
    if (!fgets(line, (int)size, stdin)) return feof(stdin) ? 0 : -1;
    if (strchr(line, '\n') || feof(stdin)) return 1;
    int ch;
    while ((ch = fgetc(stdin)) != '\n' && ch != EOF) { }
    return -1;
}

static int only_space_after(const char *line, int pos) {
    if (pos < 0) return 0;
    while (line[pos] == ' ' || line[pos] == '\r' || line[pos] == '\n' || line[pos] == '\t') pos++;
    return line[pos] == '\0';
}

static int read_int64(const char **cursor, int64_t *value) {
    char *end;
    errno = 0;
    intmax_t parsed = strtoimax(*cursor, &end, 10);
    if (end == *cursor || errno == ERANGE || parsed < INT64_MIN || parsed > INT64_MAX ||
        (*end && !isspace((unsigned char)*end))) return 0;
    *value = (int64_t)parsed;
    *cursor = end;
    return 1;
}

static int read_reference(const char **cursor, uint64_t *value) {
    const char *start = *cursor;
    while (isspace((unsigned char)*start)) start++;
    if (*start == '-') return 0;

    char *end;
    errno = 0;
    uintmax_t parsed = strtoumax(start, &end, 10);
    if (end == start || errno == ERANGE || parsed > UINT64_MAX ||
        (*end && !isspace((unsigned char)*end))) return 0;
    *value = (uint64_t)parsed;
    *cursor = end;
    return 1;
}

static int parse_request(const char *line, BDFMatchRequest *request) {
    int group, used;
    if (sscanf(line, "%d\t%lf\t%lf\t%lf\t%lf%n", &group, &request->latitude,
               &request->longitude, &request->radius_km, &request->max_eta_minutes, &used) != 5) return 0;
    request->requested_group = (BDFBloodGroup)group;

    const char *tail = line + used;
    return read_int64(&tail, &request->now_epoch) &&
           read_int64(&tail, &request->max_consent_age_seconds) &&
           read_int64(&tail, &request->max_availability_age_seconds) &&
           read_int64(&tail, &request->max_eta_age_seconds) &&
           sscanf(tail, "%lf%n", &request->eta_weight, &used) == 1 && only_space_after(tail, used);
}

static int parse_candidate(const char *line, BDFDonorCandidate *donor) {
    int group, used;
    if (!read_reference(&line, &donor->donor_ref) ||
        sscanf(line, "%d\t%lf\t%lf\t%lf\t%d\t%d\t%d\t%d%n", &group,
               &donor->latitude, &donor->longitude, &donor->eta_minutes, &donor->consent_current,
               &donor->available, &donor->blood_group_verified, &donor->profile_active, &used) != 8) return 0;
    donor->blood_group = (BDFBloodGroup)group;

    const char *tail = line + used;
    return read_int64(&tail, &donor->consent_checked_at) &&
           read_int64(&tail, &donor->availability_checked_at) &&
           read_int64(&tail, &donor->eta_checked_at) && only_space_after(tail, 0);
}

static int priority_mode(void) {
    char line[LINE_SIZE]; int severity, used = 0;
    double scarcity, waiting, severity_weight, scarcity_weight, waiting_weight;
    if (read_input_line(line, sizeof line) != 1 ||
        sscanf(line, "%d\t%lf\t%lf\t%lf\t%lf\t%lf%n", &severity, &scarcity, &waiting,
               &severity_weight, &scarcity_weight, &waiting_weight, &used) != 6 || !only_space_after(line, used)) {
        fputs("invalid priority input\n", stderr); return 2;
    }
    double score = bdf_request_priority(severity, scarcity, waiting,
                                        severity_weight, scarcity_weight, waiting_weight);
    if (!(score == score)) { fputs("invalid priority values\n", stderr); return 2; }
    printf("%.6f\n", score);
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--priority") == 0) return priority_mode();
    if (argc != 1) { fputs("unsupported command\n", stderr); return 2; }
    char line[LINE_SIZE];
    BDFMatchRequest request;
    if (read_input_line(line, sizeof line) != 1 || !parse_request(line, &request)) {
        fputs("invalid request input\n", stderr); return 2;
    }

    BDFDonorCandidate *candidates = NULL;
    size_t count = 0, capacity = 0;
    int line_status;
    while ((line_status = read_input_line(line, sizeof line)) == 1) {
        BDFDonorCandidate d;
        if (!parse_candidate(line, &d)) {
            free(candidates); fputs("invalid candidate input\n", stderr); return 2;
        }
        if (count >= MAX_CANDIDATES) {
            free(candidates); fputs("too many candidates\n", stderr); return 2;
        }
        if (count == capacity) {
            size_t next = capacity ? capacity * 2 : 32;
            if (next < capacity || next > SIZE_MAX / sizeof(*candidates)) {
                free(candidates); fputs("too many candidates\n", stderr); return 2;
            }
            BDFDonorCandidate *grown = (BDFDonorCandidate *)realloc(candidates, next * sizeof(*candidates));
            if (!grown) { free(candidates); fputs("out of memory\n", stderr); return 2; }
            candidates = grown; capacity = next;
        }
        candidates[count++] = d;
    }
    if (line_status < 0) {
        free(candidates); fputs("candidate line too long or unreadable\n", stderr); return 2;
    }

    BDFMatch *matches = count ? (BDFMatch *)malloc(count * sizeof(*matches)) : NULL;
    if (count && !matches) { free(candidates); fputs("out of memory\n", stderr); return 2; }
    size_t matched = 0;
    int rc = bdf_match(candidates, count, &request, matches, count, &matched);
    if (rc != 0) {
        free(matches); free(candidates); fputs("matcher rejected input\n", stderr); return 2;
    }
    for (size_t i = 0; i < matched; i++)
        printf("%" PRIu64 "\t%.3f\t%.2f\t%.3f\n", matches[i].donor_ref,
               matches[i].distance_km, matches[i].eta_minutes, matches[i].score);
    free(matches); free(candidates);
    return 0;
}
