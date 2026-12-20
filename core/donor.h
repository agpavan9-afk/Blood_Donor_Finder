#ifndef BDF_DONOR_H
#define BDF_DONOR_H

#include <stddef.h>

#define FIELD_BYTES 256

int valid_text(const char *text, size_t min, size_t max);
int read_field(char output[FIELD_BYTES + 1]);
int donor_command(const char *command);
int bdf_date_number(const char *text);
int bdf_effective_availability(const char *preference, const char *eligibility);
const char *donor_eligibility(const char *today, const char *gender, const char *birth_date,
                              const char *last_donation, const char *restriction);

#endif
