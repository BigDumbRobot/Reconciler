#include "wav.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static uint32_t le32(const unsigned char *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }
static uint64_t le64(const unsigned char *p) { return le32(p) | (uint64_t)le32(p + 4) << 32; }

int wav_open(wav_t *w, const char *path, char *err, size_t errLen) {
    memset(w, 0, sizeof *w);
    w->f = fopen(path, "rb");
    if (!w->f) { snprintf(err, errLen, "can't open"); return -1; }
    unsigned char h[12];
    if (fread(h, 1, 12, w->f) != 12 || (memcmp(h, "RIFF", 4) && memcmp(h, "RF64", 4)) || memcmp(h + 8, "WAVE", 4)) {
        snprintf(err, errLen, "not a WAV file"); fclose(w->f); w->f = NULL; return -1;
    }
    int rf64 = !memcmp(h, "RF64", 4), haveFmt = 0;
    uint64_t ds64Data = 0, dataSize = 0;
    struct stat st; fstat(fileno(w->f), &st);
    for (;;) {
        unsigned char c[8];
        if (fread(c, 1, 8, w->f) != 8) break;
        uint32_t sz = le32(c + 4);
        long at = ftell(w->f);
        if (!memcmp(c, "ds64", 4) && sz >= 16) {
            unsigned char b[16]; if (fread(b, 1, 16, w->f) != 16) break; ds64Data = le64(b + 8);
        } else if (!memcmp(c, "fmt ", 4) && sz >= 16) {
            unsigned char b[40] = {0}; size_t want = sz < 40 ? sz : 40;
            if (fread(b, 1, want, w->f) != want) break;
            int tag = b[0] | b[1] << 8;
            w->ch = b[2] | b[3] << 8; w->rate = (int)le32(b + 4); w->blockAlign = b[12] | b[13] << 8; w->bits = b[14] | b[15] << 8;
            if (tag == 0xFFFE && sz >= 40) tag = b[24] | b[25] << 8;            // WAVE_FORMAT_EXTENSIBLE: the sub-format
            if (tag == 3) w->isFloat = 1; else if (tag != 1) { snprintf(err, errLen, "unsupported WAV encoding %d", tag); fclose(w->f); w->f = NULL; return -1; }
            haveFmt = 1;
        } else if (!memcmp(c, "bext", 4) && sz >= 346) {
            unsigned char b[346]; if (fread(b, 1, 346, w->f) != 346) break;
            memcpy(w->date, b + 320, 10); w->date[10] = 0; memcpy(w->time, b + 330, 8); w->time[8] = 0;
            w->tref = le64(b + 338); w->hasBext = 1;
        } else if (!memcmp(c, "data", 4)) {
            w->dataOff = at;
            dataSize = (rf64 && sz == 0xFFFFFFFFu) ? ds64Data : sz;
            break;
        }
        uint64_t next = (uint64_t)at + sz + (sz & 1);
        if (fseeko(w->f, (off_t)next, SEEK_SET)) break;
    }
    if (!haveFmt || !w->dataOff) { snprintf(err, errLen, "no audio data"); fclose(w->f); w->f = NULL; return -1; }
    if (w->ch < 1 || w->blockAlign < 1 || (w->bits != 8 && w->bits != 16 && w->bits != 24 && w->bits != 32 && w->bits != 64) ||
        (w->isFloat && w->bits != 32 && w->bits != 64)) {
        snprintf(err, errLen, "unsupported sample format (%d-bit%s)", w->bits, w->isFloat ? " float" : ""); fclose(w->f); w->f = NULL; return -1;
    }
    w->bytesPer = w->bits / 8;
    // A recorder that stopped without finishing the header (power off, full card) leaves a size of 0 or one past
    // the end: what is really in the file counts.
    uint64_t avail = (uint64_t)st.st_size > (uint64_t)w->dataOff ? (uint64_t)st.st_size - (uint64_t)w->dataOff : 0;
    if (dataSize == 0 || dataSize > avail) dataSize = avail;
    w->frames = (int64_t)(dataSize / (uint64_t)w->blockAlign);
    return 0;
}

void wav_close(wav_t *w) { if (w->f) fclose(w->f); free(w->buf); memset(w, 0, sizeof *w); }

int32_t wav_decode(const wav_t *w, const unsigned char *q) {
    switch (w->bits) {
    case 8:  return ((int32_t)q[0] - 128) << 16;
    case 16: return (int32_t)(int16_t)(q[0] | q[1] << 8) * 256;
    case 24: { int32_t v = q[0] | q[1] << 8 | q[2] << 16; if (v & 0x800000) v |= ~0xFFFFFF; return v; }
    case 32:
        if (w->isFloat) { float f; memcpy(&f, q, 4); double d = (double)f * 8388608.0; if (d > 8388607) d = 8388607; if (d < -8388608) d = -8388608; return (int32_t)lrint(d); }
        return (int32_t)le32(q) >> 8;
    case 64: { double f; memcpy(&f, q, 8); double d = f * 8388608.0; if (d > 8388607) d = 8388607; if (d < -8388608) d = -8388608; return (int32_t)lrint(d); }
    }
    return 0;
}

static unsigned char *span(wav_t *w, int64_t a, long n, long *got) {
    long need = n * w->blockAlign;
    if (w->cap < need) { free(w->buf); w->buf = malloc(need); w->cap = need; }
    if (fseeko(w->f, (off_t)(w->dataOff + a * w->blockAlign), SEEK_SET)) { *got = 0; return w->buf; }
    *got = (long)fread(w->buf, w->blockAlign, n, w->f);
    return w->buf;
}

long wav_read(wav_t *w, int64_t a, long n, int c, int32_t *x, long *first) {
    memset(x, 0, sizeof(int32_t) * n);
    long skip = 0;
    if (a < 0) { skip = (long)(-a < n ? -a : n); a = 0; }
    *first = skip;
    if (skip >= n || a >= w->frames || c < 0 || c >= w->ch) { *first = n; return 0; }
    long m = n - skip; if (a + m > w->frames) m = (long)(w->frames - a);
    long got; unsigned char *b = span(w, a, m, &got);
    for (long i = 0; i < got; i++) x[skip + i] = wav_decode(w, b + i * w->blockAlign + c * w->bytesPer);
    return got;
}

long wav_read_raw(wav_t *w, int64_t a, long n, int c, unsigned char *out) {
    if (a < 0 || a + n > w->frames) return 0;
    long got; unsigned char *b = span(w, a, n, &got);
    for (long i = 0; i < got; i++) memcpy(out + i * w->bytesPer, b + i * w->blockAlign + c * w->bytesPer, w->bytesPer);
    return got;
}

void wav_encode(const wav_t *fmt, int32_t v, unsigned char *out) {
    switch (fmt->bits) {
    case 8:  { long s = (v + 32768) >> 16; if (s > 127) s = 127; if (s < -128) s = -128; out[0] = (unsigned char)(s + 128); break; }
    case 16: { long s = (v + 128) >> 8; if (s > 32767) s = 32767; if (s < -32768) s = -32768; out[0] = s & 255; out[1] = (s >> 8) & 255; break; }
    case 24: out[0] = v & 255; out[1] = (v >> 8) & 255; out[2] = (v >> 16) & 255; break;
    case 32:
        if (fmt->isFloat) { float f = (float)(v / 8388608.0); memcpy(out, &f, 4); }
        else { uint32_t s = (uint32_t)v << 8; out[0] = s & 255; out[1] = (s >> 8) & 255; out[2] = (s >> 16) & 255; out[3] = s >> 24; }
        break;
    case 64: { double f = v / 8388608.0; memcpy(out, &f, 8); break; }
    }
}

static void put32(FILE *f, uint32_t v) { unsigned char b[4] = { v & 255, (v >> 8) & 255, (v >> 16) & 255, v >> 24 }; fwrite(b, 1, 4, f); }
static void put16(FILE *f, unsigned v) { unsigned char b[2] = { v & 255, (v >> 8) & 255 }; fwrite(b, 1, 2, f); }

int wav_writer_open(wav_writer_t *o, const char *path, const wav_t *fmt, uint64_t tref, const char *description) {
    memset(o, 0, sizeof *o);
    o->f = fopen(path, "wb");
    if (!o->f) return -1;
    o->bytesPer = fmt->bytesPer;
    FILE *f = o->f;
    fwrite("RIFF", 1, 4, f); o->riffSizePos = ftell(f); put32(f, 0); fwrite("WAVE", 1, 4, f);
    // bext (EBU Tech 3285 v1): description, originator, date/time, time reference
    unsigned char b[602] = {0};
    snprintf((char *)b, 256, "%s", description ? description : "");
    snprintf((char *)b + 256, 32, "Reconcile");
    memcpy(b + 320, fmt->hasBext ? fmt->date : "0000-00-00", 10);
    memcpy(b + 330, fmt->hasBext ? fmt->time : "00:00:00", 8);
    for (int i = 0; i < 8; i++) b[338 + i] = (tref >> (8 * i)) & 255;
    b[346] = 1;                                                            // version 1
    fwrite("bext", 1, 4, f); put32(f, sizeof b); fwrite(b, 1, sizeof b, f);
    fwrite("fmt ", 1, 4, f); put32(f, 16); put16(f, fmt->isFloat ? 3 : 1); put16(f, 1); put32(f, (uint32_t)fmt->rate);
    put32(f, (uint32_t)(fmt->rate * fmt->bytesPer)); put16(f, (unsigned)fmt->bytesPer); put16(f, (unsigned)fmt->bits);
    fwrite("data", 1, 4, f); o->dataSizePos = ftell(f); put32(f, 0);
    return ferror(f) ? -1 : 0;
}

int wav_writer_put(wav_writer_t *o, const unsigned char *bytes, long frames) {
    if (fwrite(bytes, o->bytesPer, frames, o->f) != (size_t)frames) return -1;
    o->frames += frames; return 0;
}

int wav_writer_close(wav_writer_t *o) {
    FILE *f = o->f; int bad = 0;
    uint64_t dataBytes = (uint64_t)o->frames * o->bytesPer;
    if (dataBytes & 1) fputc(0, f);
    long end = ftell(f);
    fseek(f, o->dataSizePos, SEEK_SET); put32(f, (uint32_t)dataBytes);
    fseek(f, o->riffSizePos, SEEK_SET); put32(f, (uint32_t)(end - 8));
    if (fflush(f) || ferror(f)) bad = 1;
    if (fsync(fileno(f))) bad = 1;
    if (fclose(f)) bad = 1;
    o->f = NULL;
    return bad ? -1 : 0;
}
