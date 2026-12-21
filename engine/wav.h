// WAV / BWF / RF64 reading and clip writing for the Reconcile engine.
// Every sample is handed out as int32 on a 24-bit scale (16-bit << 8, 32-bit >> 8, float × 2^23), so files of
// different formats compare directly. Raw bytes are available too, so a clip copies the master bit for bit.
#pragma once
#include <stdint.h>
#include <stdio.h>

typedef struct {
    FILE *f;
    int ch, bits, isFloat, rate, blockAlign, bytesPer;
    int64_t dataOff, frames;
    uint64_t tref; int hasBext;
    char date[11], time[9];
    unsigned char *buf; long cap;        // read buffer
} wav_t;

int  wav_open(wav_t *w, const char *path, char *err, size_t errLen);
void wav_close(wav_t *w);
/// Frames [a, a+n) of channel c on the 24-bit scale. Frames outside the file read as 0; returns how many
/// were inside (counted from the first inside frame) and sets *first to the first inside index (or n).
long wav_read(wav_t *w, int64_t a, long n, int c, int32_t *x, long *first);
/// Raw sample bytes of channel c for frames [a, a+n) (must be inside the file). Returns frames read.
long wav_read_raw(wav_t *w, int64_t a, long n, int c, unsigned char *out);
/// One 24-bit-scale sample into this file's sample format (bytesPer bytes).
void wav_encode(const wav_t *fmt, int32_t v, unsigned char *out);

typedef struct { FILE *f; int64_t frames; long dataSizePos, riffSizePos; int bytesPer; } wav_writer_t;
/// A mono clip in the format of `fmt` (bits, float, rate), with a bext chunk carrying `tref` and the
/// description, and the master's origination date/time.
int  wav_writer_open(wav_writer_t *o, const char *path, const wav_t *fmt, uint64_t tref, const char *description);
int  wav_writer_put(wav_writer_t *o, const unsigned char *bytes, long frames);
int  wav_writer_close(wav_writer_t *o);
/// One stored sample (bytesPer bytes) to the 24-bit scale.
int32_t wav_decode(const wav_t *w, const unsigned char *q);
