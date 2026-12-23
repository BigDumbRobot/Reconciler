// Reconcile engine: compares master recordings with a backup recording, sample by sample, and writes repairs.
//
//   reconcile-engine probe <file>...           one JSON line per file: format, length, BWF time reference
//   reconcile-engine envelope <file> <out> [<copy>]   10 ms log-energy envelope of every channel (cache for pairing);
//                                              with <copy>, the same single read also writes a byte-exact copy
//   reconcile-engine quick  < job.txt          the quick look: pair and compare by envelopes only (no audio read)
//   reconcile-engine take   < job.txt          pair a take's master tracks inside the backup, then verify them
//   reconcile-engine repair < job.txt          write one repair clip and verify it
//   reconcile-engine fill   < job.txt          fill dropouts in one clip: from the backup when it has them, else estimated
//   reconcile-engine rspeed <file> <MB>          uncached sequential read speed from the file's middle: {"mbps":x}
//   reconcile-engine wspeed <dir> <MB>           uncached write speed of a test file in <dir> (removed): {"mbps":x}
//
// take job (text, one item per line):
//   tol <n>                                      sample tolerance on the 24-bit scale (default 64)
//   mode verify|pair                             pair: stop after pairing
//   backup <idx> <wavPath>                       every backup file (the path is the rest of the line: it may hold spaces)
//   env <envFile>                                its envelope cache (from `envelope`), for the backup line above
//   track <id> <ch> <hintBackup|-1> <hintCh> <hintOff> <wavPath>
// take output (JSON lines):
//   {"t":id,"pair":{"state":"exact|approx|silent|none","backup":i,"ch":c,"off":o,"r":r}}   backup = master + off
//   {"t":id,"seg":{"at":s,"off":o}}            the offset from master sample s on (a backup skip changes it)
//   {"t":id,"ev":{"kind":..,"start":s,"len":n,"runs":k,"peakDb":d}}
//      kinds: master_silence, master_held, master_differs (the master is wrong); backup_silence, backup_held,
//      backup_missing, backup_skip (the backup is wrong); master_skip (the backup has audio the master lacks)
//   {"t":id,"hole":{"start":s,"len":n,"db":d}}  a dropout in the master itself, found with or without a backup: 8 or
//      more samples of exact zero with audio (any level) in the 10 ms before and after. Every track, paired or not.
//   {"p":0.42}                                  take progress;  {"t":id,"done":{"compared":n,"mismatched":m}}
//
// quick job: like take (backup/env lines), plus per track `tenv <envFile>` (the master's own envelope) after its
// track line. Pairs by envelope correlation (a hint first), then flags 10 ms blocks where one side is ≥ 10 dB below
// the other while the other has signal. It finds dropouts of about 5 ms and longer; never proof of a clean track.
// quick output: {"t":id,"pair":{...}} as take, {"t":id,"qev":{"kind":"master_dropout|backup_dropout|backup_skip|master_skip","start":s,"len":n}},
//   {"t":id,"qseg":{"at":s,"off":o}} (the backup's place moved),  {"t":id,"qdone":{"blocks":n}}
//
// repair job:
//   master <ch> <path>  /  backup <ch> <path>  /  seg <at> <off> (repeated, ascending)  /  miss <start> <len>
//   span <start> <len> (replace from the backup; mode master)  /  clip <start> <end>  /  mode master|backup
//   tref <n>  /  tol <n>  /  out <path>
// repair output: {"p":x} then {"ok":true,"frames":n} or {"ok":false,"unable":true|false,"reason":"..."}
//
// fill job:
//   master <ch> <path>  /  hole <start> <len> (repeated)  /  cand <ch> <off> <radius> <path> (repeated: a backup
//   channel where the master's audio may sit, backup = master + off ± radius)  /  clip <start> <end>  /  tref <n>
//   est 0|1 (estimate holes the backup can't fill; default 1)  /  out <path>
// Each hole is placed in a backup by the audio either side of it (sample-exact, any level), and taken from there
// unless the backup has the same hole. Otherwise, up to 10 ms, it is estimated from the audio either side (gap-wise
// Janssen autoregressive interpolation, see ar_fill: plausible, never the original). Everything else in the clip is the master, bit for bit.
// fill output: {"hole":{"start":s,"len":n,"source":"backup|estimate|none","why":"..."[,"ch":c,"off":o]}} per hole,
//   then {"ok":true,"frames":n,"backup":k,"estimate":j,"none":z} or {"ok":false,"unable":true|false,"reason":"..."}
#include "wav.h"
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <sys/time.h>
#include <unistd.h>

#define BLOCK 480                 // envelope block: 10 ms at 48 kHz
#define COARSE 10                 // coarse envelope: 100 ms
#define CHUNK 48000
#define SIGNAL 2650               // about -70 dBFS on the 24-bit scale
#define SIG_DB 68.5f              // the same, as block energy in dB
#define MAXB 512
#define MAXT 512
#define MAXSEG 4096

static void jstr(const char *s) {
    putchar('"');
    for (; *s; s++) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') printf("\\%c", c);
        else if (c < 0x20) printf("\\u%04x", c);
        else putchar(c);
    }
    putchar('"');
}
static double db24(double v) { return v > 0 ? 20 * log10(v / 8388608.0) : -200; }

// ---------------------------------------------------------------------------------------------- probe
static int cmd_probe(int argc, char **argv) {
    for (int i = 2; i < argc; i++) {
        wav_t w; char err[128];
        printf("{\"path\":"); jstr(argv[i]);
        if (wav_open(&w, argv[i], err, sizeof err)) { printf(",\"ok\":false,\"error\":"); jstr(err); printf("}\n"); continue; }
        printf(",\"ok\":true,\"channels\":%d,\"rate\":%d,\"bits\":%d,\"float\":%s,\"frames\":%lld,\"bext\":%s,\"tref\":%llu",
               w.ch, w.rate, w.bits, w.isFloat ? "true" : "false", (long long)w.frames, w.hasBext ? "true" : "false",
               (unsigned long long)w.tref);
        if (w.hasBext) { printf(",\"date\":"); jstr(w.date); printf(",\"time\":"); jstr(w.time); }
        printf("}\n");
        wav_close(&w);
    }
    return 0;
}

// ------------------------------------------------------------------------------------------- envelope
typedef struct { uint32_t ch; uint64_t blocks; float *e; } env_t;   // e[block * ch + c]

static int copy_bytes(FILE *from, FILE *to, int64_t n, unsigned char *buf, size_t cap) {
    while (n > 0) {
        size_t k = (size_t)(n < (int64_t)cap ? n : (int64_t)cap), got = fread(buf, 1, k, from);
        if (got == 0) return -1;
        if (to && fwrite(buf, 1, got, to) != got) return -2;
        n -= (int64_t)got;
    }
    return 0;
}

// One sequential pass over the file in big reads (an SD card reads fastest that way): the envelope, and with `cpy`
// a byte-exact copy written as it goes (header, audio, anything after the audio).
static int cmd_envelope(const char *in, const char *out, const char *cpy) {
    wav_t w; char err[128];
    if (wav_open(&w, in, err, sizeof err)) { printf("{\"ok\":false,\"error\":"); jstr(err); printf("}\n"); return 1; }
    uint64_t blocks = (uint64_t)(w.frames / BLOCK);
    char tmp[2100], ctmp[2100]; snprintf(tmp, sizeof tmp, "%s.part", out);
    FILE *o = fopen(tmp, "wb"), *c = NULL;
    if (!o) { printf("{\"ok\":false,\"error\":\"can't write the cache\"}\n"); return 1; }
    if (cpy) { snprintf(ctmp, sizeof ctmp, "%s.part", cpy); c = fopen(ctmp, "wb"); if (!c) { fclose(o); remove(tmp); printf("{\"ok\":false,\"error\":\"can't write the copy\"}\n"); return 1; } }
    uint32_t hdr[3] = { 0x564e4552u /* RENV */, 1, (uint32_t)w.ch };
    fwrite(hdr, 4, 3, o); fwrite(&blocks, 8, 1, o);
    long per = (long)((8L << 20) / ((long)BLOCK * w.blockAlign)); if (per < 1) per = 1;   // ~8 MB a read
    size_t cap = (size_t)per * BLOCK * w.blockAlign;
    unsigned char *buf = malloc(cap);
    double *acc = malloc(sizeof(double) * w.ch); float *row = malloc(sizeof(float) * w.ch);
    int bad = 0;
    fseeko(w.f, 0, SEEK_SET);
    if (c && copy_bytes(w.f, c, w.dataOff, buf, cap)) bad = 1;                 // the header, as it is
    fseeko(w.f, (off_t)w.dataOff, SEEK_SET);
    double lastP = -1; uint64_t done = 0;
    while (!bad && done < blocks) {
        long nb = (long)(blocks - done < (uint64_t)per ? blocks - done : (uint64_t)per);
        size_t got = fread(buf, (size_t)w.blockAlign * BLOCK, (size_t)nb, w.f);
        if (c && got && fwrite(buf, (size_t)w.blockAlign * BLOCK, got, c) != got) { bad = 2; break; }
        for (size_t k = 0; k < got; k++) {
            for (int ch = 0; ch < w.ch; ch++) acc[ch] = 0;
            for (int i = 0; i < BLOCK; i++) {
                const unsigned char *q = buf + (k * BLOCK + i) * w.blockAlign;
                for (int ch = 0; ch < w.ch; ch++) { double v = wav_decode(&w, q + ch * w.bytesPer); acc[ch] += v * v; }
            }
            for (int ch = 0; ch < w.ch; ch++) row[ch] = (float)(10 * log10(acc[ch] / BLOCK + 1.0));
            fwrite(row, sizeof(float), w.ch, o);
        }
        done += got;
        if ((long)got < nb) { blocks = done; break; }                            // a file cut short: what is there
        double p = (double)done / (double)(blocks ? blocks : 1);
        if (p - lastP >= 0.005) { printf("{\"p\":%.4f}\n", p); fflush(stdout); lastP = p; }
    }
    if (c && !bad) {                                                            // the rest: a partial block, chunks after the audio
        off_t at = (off_t)(w.dataOff + (int64_t)done * BLOCK * w.blockAlign), end;
        fseeko(w.f, 0, SEEK_END); end = ftello(w.f); fseeko(w.f, at, SEEK_SET);
        if (end > at && copy_bytes(w.f, c, (int64_t)(end - at), buf, cap)) bad = 1;
    }
    fseeko(o, 12, SEEK_SET); fwrite(&blocks, 8, 1, o);
    if (fclose(o)) bad = 2;
    if (c && fclose(c)) bad = 2;
    if (bad || rename(tmp, out) || (c && rename(ctmp, cpy))) {
        remove(tmp); if (c) remove(ctmp);
        printf("{\"ok\":false,\"error\":\"%s\"}\n", bad == 1 ? "the backup couldn't be read to the end" : "can't write the cache (disk full?)"); return 1;
    }
    printf("{\"ok\":true,\"blocks\":%llu,\"channels\":%d%s}\n", (unsigned long long)blocks, w.ch, c ? ",\"copied\":true" : "");
    wav_close(&w); free(buf); free(acc); free(row);
    return 0;
}

static int env_load(const char *path, env_t *e) {
    FILE *f = fopen(path, "rb"); if (!f) return -1;
    uint32_t hdr[3]; uint64_t blocks;
    if (fread(hdr, 4, 3, f) != 3 || hdr[0] != 0x564e4552u || fread(&blocks, 8, 1, f) != 1) { fclose(f); return -1; }
    e->ch = hdr[2]; e->blocks = blocks; e->e = malloc(sizeof(float) * blocks * e->ch + 4);
    size_t got = fread(e->e, sizeof(float), blocks * e->ch, f); fclose(f);
    if (got != blocks * e->ch) { free(e->e); e->e = NULL; return -1; }
    return 0;
}

// ------------------------------------------------------------------------------------------------ FFT
static void fft(double *re, double *im, long n, int inverse) {
    for (long i = 1, j = 0; i < n; i++) {
        long bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
        if (i < j) { double t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (long len = 2; len <= n; len <<= 1) {
        double a = 2 * M_PI / len * (inverse ? 1 : -1), wr = cos(a), wi = sin(a);
        for (long i = 0; i < n; i += len) {
            double cr = 1, ci = 0;
            for (long j = 0; j < len / 2; j++) {
                long u = i + j, v = i + j + len / 2;
                double xr = re[v] * cr - im[v] * ci, xi = re[v] * ci + im[v] * cr;
                re[v] = re[u] - xr; im[v] = im[u] - xi; re[u] += xr; im[u] += xi;
                double t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
            }
        }
    }
    if (inverse) for (long i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

// --------------------------------------------------------------------------------------------- take
typedef struct {
    int idx; char path[2048]; char envPath[2048];
    wav_t w; int open, failed;
    env_t env; int envLoaded; float **coarse; long ncoarse;    // coarse[c][k]
} bfile_t;

typedef struct { int kind; int64_t start, end; long runs; long pk; } pend_t;

typedef struct {
    int id, ch; char path[2048]; char tenv[2048];
    wav_t w; int ok;
    int hb, hc; int64_t hoff;                 // hint
    float *fine; long nfine;                  // master envelope, 10 ms
    long spot1, spot2;                        // loud sample positions for exact matching (-1: none)
    int state;                                // 0 none, 1 exact, 2 approx, 3 silent, 4 silent but hinted
    int bf, bc; int64_t off; double r; long tol;
    // walk
    int inRun; int64_t runStart; long rlen, mz, bz, mh, bh, pk; int32_t prevA, prevB;
    int inMiss; int64_t missStart; int missSig; int64_t skipUntil; int64_t refindAfter;
    pend_t pend; int hasPend; long events;
    int64_t compared, mismatched;
    // concealment: a short stretch the master's recorder filled in with a straight line (see conceal)
    int cst; int64_t cnext, cstart; long cok, cbefore, cn, cend, cpk; int32_t ca0, cb0, chist[32], cpre[32]; int chi;
    int32_t cm[100], cb[100];
} trk_t;

enum { K_MASTER_SILENCE, K_MASTER_HELD, K_MASTER_DIFFERS, K_BACKUP_SILENCE, K_BACKUP_HELD, K_BACKUP_MISSING, K_BACKUP_SKIP, K_MASTER_SKIP, K_MASTER_CONCEALED };
static const char *KNAME[] = { "master_silence", "master_held", "master_differs", "backup_silence", "backup_held", "backup_missing", "backup_skip", "master_skip", "master_concealed" };

static bfile_t B[MAXB]; static int nb;
static trk_t T[MAXT]; static int nt;
static long baseTol = 64;

static int bopen(bfile_t *b) {
    if (b->open) return 0;
    if (b->failed) return -1;
    char err[128];
    if (wav_open(&b->w, b->path, err, sizeof err)) { b->failed = 1; return -1; }
    b->open = 1; return 0;
}

static int bload_env(bfile_t *b) {
    if (b->envLoaded) return b->env.e ? 0 : -1;
    b->envLoaded = 1;
    if (env_load(b->envPath, &b->env)) return -1;
    b->ncoarse = (long)(b->env.blocks / COARSE);
    b->coarse = malloc(sizeof(float *) * b->env.ch);
    for (uint32_t c = 0; c < b->env.ch; c++) {
        b->coarse[c] = malloc(sizeof(float) * (b->ncoarse + 1));
        for (long k = 0; k < b->ncoarse; k++) {
            double s = 0; for (int j = 0; j < COARSE; j++) s += b->env.e[(k * COARSE + j) * b->env.ch + c];
            b->coarse[c][k] = (float)(s / COARSE);
        }
    }
    return 0;
}

static long tol_for(const wav_t *a, const wav_t *b) {
    int ba = a->isFloat ? 24 : a->bits, bb = b->isFloat ? 24 : b->bits, m = ba < bb ? ba : bb;
    if (m >= 24) return baseTol;
    long t = 2L << (24 - m); return t > baseTol ? t : baseTol;
}

// ---- dropouts in the master itself: runs of exact zero inside audio, at any level (the backup isn't needed)
#define HOLE_MIN 8                // samples of exact zero
#define HOLE_CTX 480              // audio wanted within 10 ms either side
#define HOLE_AUD 8                // "audio": above 8 steps on the 24-bit scale (about -120 dBFS)
typedef struct { int64_t at, len, end; long before, after; } hole_t;
typedef struct { int64_t run, runAt, lastAud; long ring[512]; int ri; hole_t pend[32]; int np; long out; } hscan_t;
static void hole_emit(int id, hscan_t *h, const hole_t *q) {
    if (++h->out > 2000) return;
    long pk = q->before > q->after ? q->before : q->after;
    printf("{\"t\":%d,\"hole\":{\"start\":%lld,\"len\":%lld,\"db\":%.1f}}\n", id, (long long)q->at, (long long)q->len, db24((double)pk));
}
static void hole_scan(int id, hscan_t *h, const int32_t *x, long n, int64_t pos) {
    for (long i = 0; i < n; i++) {
        int64_t idx = pos + i; long a = labs((long)x[i]);
        for (int p = h->np - 1; p >= 0; p--) {
            hole_t *q = &h->pend[p];
            if (a > q->after) q->after = a;
            if (idx >= q->end + HOLE_CTX) { if (q->after > HOLE_AUD) hole_emit(id, h, q); h->pend[p] = h->pend[--h->np]; }
        }
        if (x[i] == 0) { if (!h->run) h->runAt = idx; h->run++; continue; }
        if (h->run >= HOLE_MIN && h->runAt > HOLE_CTX && h->runAt - h->lastAud <= HOLE_CTX && h->np < 32) {
            long before = 0; for (int k = 0; k < 512; k++) if (h->ring[k] > before) before = h->ring[k];
            h->pend[h->np++] = (hole_t){ h->runAt, h->run, idx, before, 0 };
        }
        h->run = 0;
        if (a > HOLE_AUD) h->lastAud = idx;
        h->ring[h->ri] = a; h->ri = (h->ri + 1) & 511;
    }
}

// Master envelope and two loud spots close together (so a backup skip rarely falls between them); its dropouts too.
static void master_env(trk_t *t) {
    t->nfine = (long)(t->w.frames / BLOCK);
    t->fine = malloc(sizeof(float) * (t->nfine + 1));
    int32_t *x = malloc(sizeof(int32_t) * BLOCK * 100); long first;
    hscan_t *hs = calloc(1, sizeof *hs); hs->lastAud = -((int64_t)1 << 40);
    for (long k = 0; k < t->nfine; k += 100) {
        long n = t->nfine - k < 100 ? t->nfine - k : 100;
        wav_read(&t->w, (int64_t)k * BLOCK, n * BLOCK, t->ch, x, &first);
        hole_scan(t->id, hs, x, n * BLOCK, (int64_t)k * BLOCK);
        for (long j = 0; j < n; j++) {
            double s = 0; for (int i = 0; i < BLOCK; i++) { double v = x[j * BLOCK + i]; s += v * v; }
            t->fine[k + j] = (float)(10 * log10(s / BLOCK + 1.0));
        }
    }
    {   // the last partial block: dropouts only
        int64_t at = (int64_t)t->nfine * BLOCK; long n = (long)(t->w.frames - at);
        if (n > 0) { wav_read(&t->w, at, n, t->ch, x, &first); hole_scan(t->id, hs, x, n, at); }
    }
    free(hs); fflush(stdout);
    free(x);
    long best = -1; float be = SIG_DB;
    for (long k = 0; k < t->nfine; k++) if (t->fine[k] > be) { be = t->fine[k]; best = k; }
    t->spot1 = best < 0 ? -1 : best * BLOCK; t->spot2 = -1;
    if (best >= 0) {
        long b2 = -1; float e2 = SIG_DB;
        for (long k = best - 300; k <= best + 300; k++) {
            if (k < 0 || k >= t->nfine || labs(k - best) < 50) continue;
            if (t->fine[k] > e2) { e2 = t->fine[k]; b2 = k; }
        }
        t->spot2 = b2 < 0 ? -1 : b2 * BLOCK;
    }
}

static int match_at(wav_t *m, int mch, int64_t mpos, wav_t *b, int bch, int64_t bpos, long n, long tol) {
    int32_t a[BLOCK], y[BLOCK]; long f1, f2;
    if (n > BLOCK) n = BLOCK;
    if (wav_read(m, mpos, n, mch, a, &f1) != n || wav_read(b, bpos, n, bch, y, &f2) != n) return 0;
    for (long i = 0; i < n; i++) if (labs((long)a[i] - y[i]) > tol) return 0;
    return 1;
}

/// Exact offset (backup = master + off) near `approx` (± W samples), checked at master position `spot` and
/// confirmed at `spot2` when there is one. 1 = found.
static int exact_find(wav_t *m, int mch, int64_t spot, int64_t spot2, wav_t *b, int bch, int64_t approx, long W, long tol, int64_t *out) {
    if (spot < 0) return 0;
    int32_t a[BLOCK]; long f;
    if (wav_read(m, spot, BLOCK, mch, a, &f) != BLOCK) return 0;
    // enough audio to tell places apart: a quarter of the block above twice the tolerance (room noise will do)
    long sig = 0; for (int i = 0; i < BLOCK; i++) if (labs(a[i]) > 2 * tol) sig++;
    if (sig < BLOCK / 4) return 0;
    long span = 2 * W + BLOCK;
    int32_t *y = malloc(sizeof(int32_t) * span);
    long got = wav_read(b, spot + approx - W, span, bch, y, &f);
    int found = 0;
    if (got > 0) {
        // nearest to `approx` first: a recorder that wrote a buffer twice holds the same audio in two places
        for (long dl = 0; dl <= W && !found; dl++) for (int sg = 0; sg < (dl ? 2 : 1) && !found; sg++) {
            long k = W + (sg ? -dl : dl);
            if (k < f || k + BLOCK > f + got) continue;
            if (labs((long)a[0] - y[k]) > tol) continue;
            int i = 1; for (; i < BLOCK; i++) if (labs((long)a[i] - y[k + i]) > tol) break;
            if (i < BLOCK) continue;
            int64_t cand = approx - W + k;
            if (spot2 >= 0 && !match_at(m, mch, spot2, b, bch, spot2 + cand, BLOCK, tol)) continue;
            *out = cand; found = 1;
        }
    }
    free(y);
    return found;
}

// Normalised cross-correlation of a master window inside one backup channel's coarse envelope (FFT).
static double ncc_search(const double *mw, long w, const float *bc, long N, long P, double *ar, double *ai,
                         const double *mr, const double *mi, long *bestL) {
    if (N < w) return -2;
    for (long i = 0; i < P; i++) { ar[i] = i < N ? bc[i] : 0; ai[i] = 0; }
    fft(ar, ai, P, 0);
    for (long i = 0; i < P; i++) {             // B * conj(M)
        double r = ar[i] * mr[i] + ai[i] * mi[i], im = ai[i] * mr[i] - ar[i] * mi[i];
        ar[i] = r; ai[i] = im;
    }
    fft(ar, ai, P, 1);
    double s = 0, s2 = 0, best = -2; long bl = -1;
    for (long i = 0; i < w; i++) { s += bc[i]; s2 += (double)bc[i] * bc[i]; }
    for (long L = 0; L + w <= N; L++) {
        if (L) { double o = bc[L - 1], n = bc[L + w - 1]; s += n - o; s2 += n * n - o * o; }
        double var = s2 - s * s / w;
        if (var > 1e-6 * w) { double r = ar[L] / sqrt(var); if (r > best) { best = r; bl = L; } }
    }
    (void)mw;
    *bestL = bl;
    return best;
}

/// Fine (10 ms) NCC of the master envelope window against backup channel c around fine lag L0 (± R).
static double ncc_fine(const trk_t *t, long ws, long w, const bfile_t *b, int c, long L0, long R, long *bestL) {
    double mm = 0; for (long i = 0; i < w; i++) mm += t->fine[ws + i]; mm /= w;
    double mv = 0; for (long i = 0; i < w; i++) { double d = t->fine[ws + i] - mm; mv += d * d; }
    double best = -2; *bestL = L0;
    for (long L = L0 - R; L <= L0 + R; L++) {
        if (L < 0 || L + w > (long)b->env.blocks) continue;
        double bm = 0; for (long i = 0; i < w; i++) bm += b->env.e[(L + i) * b->env.ch + c]; bm /= w;
        double bv = 0, cv = 0;
        for (long i = 0; i < w; i++) { double d = b->env.e[(L + i) * b->env.ch + c] - bm; bv += d * d; cv += d * (t->fine[ws + i] - mm); }
        double r = cv / sqrt(mv * bv + 1e-12);
        if (r > best) { best = r; *bestL = L; }
    }
    return best;
}

static void pair_print(const trk_t *t) {
    static const char *S[] = { "none", "exact", "approx", "silent", "silent" };
    printf("{\"t\":%d,\"pair\":{\"state\":\"%s\"", t->id, S[t->state]);
    if (t->state == 1 || t->state == 2 || t->state == 4) printf(",\"backup\":%d,\"ch\":%d,\"off\":%lld", B[t->bf].idx, t->bc, (long long)t->off);
    if (t->state == 2) printf(",\"r\":%.3f", t->r);
    if (t->state == 4) printf(",\"hinted\":true");
    printf("}}\n"); fflush(stdout);
}

/// This track's loudest spots within ±3 s of master sample `center` (where another track's offset is known to hold).
static void spots_near(const trk_t *t, int64_t center, int64_t *s1, int64_t *s2) {
    long c = (long)(center / BLOCK), best = -1, b2 = -1; float e1 = SIG_DB, e2 = SIG_DB;
    for (long k = c - 300; k <= c + 300; k++) if (k >= 0 && k < t->nfine && t->fine[k] > e1) { e1 = t->fine[k]; best = k; }
    if (best >= 0) for (long k = best - 300; k <= best + 300; k++)
        if (k >= 0 && k < t->nfine && labs(k - best) >= 50 && labs(k - c) <= 300 && t->fine[k] > e2) { e2 = t->fine[k]; b2 = k; }
    *s1 = best < 0 ? -1 : (int64_t)best * BLOCK; *s2 = b2 < 0 ? -1 : (int64_t)b2 * BLOCK;
}

static int try_pair_at(trk_t *t, int bf, int bc, int64_t approx, long W, int64_t s1, int64_t s2) {
    bfile_t *b = &B[bf];
    if (s1 < 0 || bopen(b) || bc >= b->w.ch || b->w.rate != t->w.rate) return 0;
    long tol = tol_for(&t->w, &b->w); int64_t off;
    if (!exact_find(&t->w, t->ch, s1, s2, &b->w, bc, approx, W, tol, &off)) return 0;
    t->state = 1; t->bf = bf; t->bc = bc; t->off = off; t->tol = tol;
    return 1;
}

static int try_pair(trk_t *t, int bf, int bc, int64_t approx, long W) {
    bfile_t *b = &B[bf];
    if (bopen(b) || bc >= b->w.ch || b->w.rate != t->w.rate) return 0;
    long tol = tol_for(&t->w, &b->w); int64_t off;
    if (!exact_find(&t->w, t->ch, t->spot1, t->spot2, &b->w, bc, approx, W, tol, &off)) return 0;
    t->state = 1; t->bf = bf; t->bc = bc; t->off = off; t->tol = tol;
    return 1;
}

static int find_bidx(int idx) { for (int i = 0; i < nb; i++) if (B[i].idx == idx) return i; return -1; }

/// Full search: the master's loudest stretch (up to 5 min) against every backup channel's envelope.
static void fft_search_w(trk_t *t, int exact, long wmax) {
    long nc = t->nfine / COARSE; if (nc < 20) return;
    double *mc = malloc(sizeof(double) * nc);
    for (long k = 0; k < nc; k++) { double s = 0; for (int j = 0; j < COARSE; j++) s += t->fine[k * COARSE + j]; mc[k] = s / COARSE; }
    long maxN = 0;
    for (int i = 0; i < nb; i++) if (!bload_env(&B[i]) && B[i].ncoarse > maxN) maxN = B[i].ncoarse;
    long w = nc < wmax ? nc : wmax; if (w > maxN * 9 / 10) w = maxN * 9 / 10;
    if (w < 20) { free(mc); return; }
    // the window with the most movement
    long ws = 0; double bestVar = -1;
    for (long s = 0; s + w <= nc; s += (w / 4 > 0 ? w / 4 : 1)) {
        double m = 0, v = 0; for (long i = 0; i < w; i++) m += mc[s + i]; m /= w;
        for (long i = 0; i < w; i++) v += (mc[s + i] - m) * (mc[s + i] - m);
        if (v > bestVar) { bestVar = v; ws = s; }
    }
    if (bestVar < 1.0 * w) { free(mc); return; }              // nothing moves: can't pair by content
    long P = 1; while (P < maxN + w) P <<= 1;
    double *mr = calloc(P, sizeof(double)), *mi = calloc(P, sizeof(double)), *ar = malloc(sizeof(double) * P), *ai = malloc(sizeof(double) * P);
    double m = 0; for (long i = 0; i < w; i++) m += mc[ws + i]; m /= w;
    double nrm = 0; for (long i = 0; i < w; i++) { mr[i] = mc[ws + i] - m; nrm += mr[i] * mr[i]; }
    nrm = sqrt(nrm); for (long i = 0; i < w; i++) mr[i] /= nrm;
    fft(mr, mi, P, 0);
    typedef struct { double r; int bf, c; long L; } cand_t;
    cand_t cand[64]; int ncand = 0;
    for (int i = 0; i < nb; i++) {
        bfile_t *b = &B[i];
        if (!b->env.e || bopen(b) || b->w.rate != t->w.rate) continue;
        for (uint32_t c = 0; c < b->env.ch; c++) {
            long L; double r = ncc_search(NULL, w, b->coarse[c], b->ncoarse, P, ar, ai, mr, mi, &L);
            if (r < 0.5 || L < 0) continue;
            cand_t x = { r, i, (int)c, L };
            if (ncand < 64) cand[ncand++] = x;
            else { int lo = 0; for (int k = 1; k < 64; k++) if (cand[k].r < cand[lo].r) lo = k; if (cand[lo].r < r) cand[lo] = x; }
        }
    }
    for (int a = 0; a < ncand; a++) for (int b2 = a + 1; b2 < ncand; b2++) if (cand[b2].r > cand[a].r) { cand_t x = cand[a]; cand[a] = cand[b2]; cand[b2] = x; }
    double bestApprox = 0; int abf = -1, abc = 0; int64_t aoff = 0;
    for (int k = 0; k < ncand && k < 8; k++) {
        long Lf; long fws = ws * COARSE, fw = w * COARSE;
        double rf = ncc_fine(t, fws, fw, &B[cand[k].bf], cand[k].c, cand[k].L * COARSE, 15, &Lf);
        int64_t approx = (int64_t)(Lf - fws) * BLOCK;
        if (!exact) {                                          // quick: the best 5 s inside, so a backup skip can't spoil it
            long span = w * COARSE, step = span / 20 > 250 ? span / 20 : 250;
            for (long sw = fws; sw + 500 <= fws + span; sw += step) {
                double m = 0, v = 0; for (long i = 0; i < 500; i++) m += t->fine[sw + i]; m /= 500;
                for (long i = 0; i < 500; i++) v += (t->fine[sw + i] - m) * (t->fine[sw + i] - m);
                if (v < 4.0 * 500) continue;
                long Ls; double r = ncc_fine(t, sw, 500, &B[cand[k].bf], cand[k].c, cand[k].L * COARSE + (sw - fws), 15, &Ls);
                if (r > rf) { rf = r; approx = (int64_t)(Ls - sw) * BLOCK; }
            }
        }
        if (exact && try_pair(t, cand[k].bf, cand[k].c, approx, 2 * BLOCK)) { t->r = rf; break; }
        if (rf > bestApprox) { bestApprox = rf; abf = cand[k].bf; abc = cand[k].c; aoff = approx; }
    }
    if (t->state != 1 && abf >= 0 && bestApprox > 0.9) { t->state = 2; t->bf = abf; t->bc = abc; t->off = aoff; t->r = bestApprox; }
    free(mc); free(mr); free(mi); free(ar); free(ai);
}

// The whole take first (5 min at most); a backup skip inside it spoils that fit, so then 20 s, then 5 s, each the
// stretch of the take with the most movement.
static void fft_search(trk_t *t, int exact) {
    static const long W[] = { 3000, 200, 50 };
    for (int k = 0; k < 3 && t->state != 1; k++) { int had = t->state; fft_search_w(t, exact, W[k]); if (!exact && t->state == 2 && had != 2) break; }
}

// ---- walk
static void flush_pend(trk_t *t) {
    if (!t->hasPend) return;
    t->hasPend = 0;
    if (++t->events > 5000) return;
    if (t->pend.kind == K_BACKUP_SKIP || t->pend.kind == K_MASTER_SKIP)
        printf("{\"t\":%d,\"ev\":{\"kind\":\"%s\",\"start\":%lld,\"len\":%lld,\"runs\":1,\"amount\":%ld}}\n", t->id, KNAME[t->pend.kind],
               (long long)t->pend.start, (long long)(t->pend.end - t->pend.start), t->pend.pk);
    else
        printf("{\"t\":%d,\"ev\":{\"kind\":\"%s\",\"start\":%lld,\"len\":%lld,\"runs\":%ld,\"peakDb\":%.1f}}\n", t->id, KNAME[t->pend.kind],
               (long long)t->pend.start, (long long)(t->pend.end - t->pend.start), t->pend.runs, db24((double)t->pend.pk));
}
static void add_event(trk_t *t, int kind, int64_t start, int64_t end, long pk) {
    if (t->hasPend && t->pend.kind == kind && start - t->pend.end <= BLOCK) {
        t->pend.end = end; t->pend.runs++; if (pk > t->pend.pk) t->pend.pk = pk; return;
    }
    flush_pend(t);
    t->pend = (pend_t){ kind, start, end, 1, pk }; t->hasPend = 1;
}
static void end_run(trk_t *t, int64_t at) {
    if (!t->inRun) return;
    t->inRun = 0;
    long len = t->rlen, mzh = t->mz + t->mh, bzh = t->bz + t->bh; int kind;
    if (mzh * 10 >= len * 9 && bzh * 2 < len) kind = t->mz >= t->mh ? K_MASTER_SILENCE : K_MASTER_HELD;
    else if (bzh * 10 >= len * 9 && mzh * 2 < len) kind = t->bz >= t->bh ? K_BACKUP_SILENCE : K_BACKUP_HELD;
    else kind = K_MASTER_DIFFERS;
    add_event(t, kind, t->runStart, at, t->pk);
}
static void end_miss(trk_t *t, int64_t at) {
    if (!t->inMiss) return;
    t->inMiss = 0;
    if (t->missSig) add_event(t, K_BACKUP_MISSING, t->missStart, at, 0);
}
static void miss(trk_t *t, int64_t at, int sig) {
    if (!t->inMiss) { t->inMiss = 1; t->missStart = at; t->missSig = 0; }
    if (sig) t->missSig = 1;
}

// ---- concealment in the master: a recorder (or the network before it) that lost a few samples and drew a straight
// line across the gap. The master then differs from the backup there, and only the shape says which side is right:
//   * the two agree (within a few steps) for 32 samples either side, so the lock is sample-exact here;
//   * inside, 3 to 64 samples, the master sits on the straight line between its neighbours (within 1.5 steps);
//   * the audio around curves plainly (median |second difference| 8 steps or more), so a line that straight is no
//     accident of quiet, slow audio;
//   * the backup's samples there curve like the audio around them (at most 4 times its largest bend): it has
//     the real waveform, not a glitch of its own.
// All four hold: the master is wrong and the backup has the audio (master_concealed, repaired like silence).
// Anything else stays master_differs (reported, never written over). Measured Dec 20: 56 concealed 6-sample spots,
// master within 0.9 steps of the line, surrounding curvature 31 or more, backup bend at most 1.35 times.
#define CMIN 3
#define CMAX 64
#define CCTX 32
#define CGAP 2                    // a sample inside that happens to match doesn't split the stretch
#define CSTRAIGHT 1.5
#define CBEND 8
static long ctol(const trk_t *t) { long f = t->tol / 16; return f < 4 ? 4 : f; }
static int cmp_long(const void *a, const void *b) { long x = *(const long *)a, y = *(const long *)b; return (x > y) - (x < y); }
static int conceal_ok(trk_t *t) {
    long len = t->cend; if (len < CMIN || len > CMAX || t->cbefore < CCTX || t->cpk <= 2 * ctol(t)) return 0;
    int32_t a1 = t->cm[len];
    for (long k = 0; k < len; k++) {
        double lin = t->ca0 + (double)(a1 - t->ca0) * (k + 1) / (len + 1);
        if (fabs(t->cm[k] - lin) > CSTRAIGHT) return 0;
    }
    // the audio either side: 32 samples before, 32 after (cm[len .. len+CCTX))
    int32_t x[2 * CCTX]; for (int i = 0; i < CCTX; i++) { x[i] = t->cpre[i]; x[CCTX + i] = t->cm[len + i]; }
    long bends[2 * CCTX], nbend = 0, big = 0;
    for (int i = 1; i < CCTX - 1; i++) bends[nbend++] = labs((long)x[i - 1] - 2L * x[i] + x[i + 1]);
    for (int i = CCTX + 1; i < 2 * CCTX - 1; i++) bends[nbend++] = labs((long)x[i - 1] - 2L * x[i] + x[i + 1]);
    for (long i = 0; i < nbend; i++) if (bends[i] > big) big = bends[i];
    qsort(bends, nbend, sizeof *bends, cmp_long);
    if (bends[nbend / 2] < CBEND) return 0;
    // the backup inside, with its neighbours (the master's, where the two agree)
    for (long k = 0; k < len; k++) {
        long p = k ? t->cb[k - 1] : t->cb0, nx = k + 1 < len ? t->cb[k + 1] : t->cm[len];
        if (labs(p - 2L * t->cb[k] + nx) > 4 * big) return 0;
    }
    return 1;
}
static void conceal_put(trk_t *t, int32_t a, int32_t b) { if (t->cn < (long)(sizeof t->cm / sizeof *t->cm)) { t->cm[t->cn] = a; t->cb[t->cn] = b; } t->cn++; }
static void conceal(trk_t *t, int64_t at, int32_t a, int32_t b) {
    if (at != t->cnext) { t->cok = 0; t->cst = 0; t->chi = 0; }
    t->cnext = at + 1;
    long d = labs((long)a - b);
    if (d > ctol(t)) {
        if (t->cst != 1 && !(t->cst == 2 && t->cok <= CGAP)) {
            // a new stretch: what came before it is its context (a pending one with a difference this close is spoilt)
            t->cst = 1; t->cstart = at; t->cn = 0; t->cpk = 0; t->ca0 = t->prevA; t->cb0 = t->prevB; t->cbefore = t->cok;
            for (int i = 0; i < CCTX; i++) t->cpre[i] = t->chist[(t->chi + i) % CCTX];
        }
        t->cst = 1; conceal_put(t, a, b); t->cend = t->cn; if (d > t->cpk) t->cpk = d; t->cok = 0;
    } else {
        t->cok++;
        if (t->cst == 1 || t->cst == 2) {
            t->cst = 2; conceal_put(t, a, b);
            if (t->cok > CGAP) t->cst = t->cend <= CMAX ? 3 : 0;
        } else if (t->cst == 3) {
            conceal_put(t, a, b);
            if (t->cn >= t->cend + CCTX) {
                if (conceal_ok(t) && ++t->events <= 5000)
                    printf("{\"t\":%d,\"ev\":{\"kind\":\"master_concealed\",\"start\":%lld,\"len\":%ld,\"runs\":1,\"peakDb\":%.1f}}\n",
                           t->id, (long long)t->cstart, t->cend, db24((double)t->cpk));
                t->cst = 0;
            }
        }
    }
    t->chist[t->chi] = a; t->chi = (t->chi + 1) % CCTX;
}

static void compare(trk_t *t, int64_t pos, long i0, long i1, const int32_t *A, const int32_t *Bv, long vlo, long vhi) {
    for (long i = i0; i < i1; i++) {
        int32_t a = A[i];
        if (i < vlo || i >= vhi) { end_run(t, pos + i); miss(t, pos + i, labs(a) > SIGNAL); t->prevA = a; continue; }
        end_miss(t, pos + i);
        int32_t b = Bv[i]; long d = labs((long)a - b);
        t->compared++;
        conceal(t, pos + i, a, b);
        if (d > t->tol) {
            t->mismatched++;
            if (!t->inRun) { t->inRun = 1; t->runStart = pos + i; t->rlen = t->mz = t->bz = t->mh = t->bh = t->pk = 0; }
            t->rlen++;
            if (a == 0) t->mz++; else if (a == t->prevA) t->mh++;
            if (b == 0) t->bz++; else if (b == t->prevB) t->bh++;
            if (d > t->pk) t->pk = d;
        } else end_run(t, pos + i);
        t->prevA = a; t->prevB = b;
    }
}

// Audio that can tell two places apart: louder than a few steps of tolerance (quiet room noise counts; digital silence doesn't).
static long dist_thr(const trk_t *t) { return 2 * t->tol; }

/// Where master audio from `at` on sits in the backup now (backup = master + off). Tries places further and further
/// past `at` (a backup that dropped audio has none of the master right after the drop), each the loudest block near
/// there that can tell places apart, confirmed at a second block. 1 = found; *where = the master place it held at.
static int refind(trk_t *t, int64_t at, int64_t *off2, int64_t *where) {
    static const long D[] = { 0, 2400, 4800, 9600, 24000, 48000, 96000, 144000, 240000, 384000, 528000, 672000 };
    static int32_t x[BLOCK * 40]; long first;
    wav_t *bw = &B[t->bf].w; long thr = dist_thr(t);
    for (unsigned d = 0; d < sizeof D / sizeof *D; d++) {
        int64_t s0 = at + D[d];
        if (s0 >= t->w.frames) break;
        long got = wav_read(&t->w, s0, BLOCK * 40, t->ch, x, &first);
        if (got < BLOCK * 2) continue;
        long nbk = (first + got) / BLOCK, b1 = -1, b2 = -1; double e1 = 0, e2 = 0;
        for (long k = first / BLOCK + (first % BLOCK ? 1 : 0); k < nbk; k++) {
            long cnt = 0; double e = 0;
            for (int i = 0; i < BLOCK; i++) { long v = labs(x[k * BLOCK + i]); if (v > thr) cnt++; e += (double)v * v; }
            if (cnt < BLOCK / 4) continue;
            if (b1 < 0 || e > e1) { e1 = e; b1 = k; }
        }
        if (b1 < 0) continue;
        for (long k = 0; k < nbk; k++) {
            if (labs(k - b1) < 4) continue;
            long cnt = 0; double e = 0;
            for (int i = 0; i < BLOCK; i++) { long v = labs(x[k * BLOCK + i]); if (v > thr) cnt++; e += (double)v * v; }
            if (cnt >= BLOCK / 4 && e > e2) { e2 = e; b2 = k; }
        }
        // the place still holds here: a fault of the recording itself, not a move (cheap, and the usual case)
        if (match_at(&t->w, t->ch, s0 + b1 * BLOCK, bw, t->bc, s0 + b1 * BLOCK + t->off, BLOCK, t->tol) &&
            (b2 < 0 || match_at(&t->w, t->ch, s0 + b2 * BLOCK, bw, t->bc, s0 + b2 * BLOCK + t->off, BLOCK, t->tol))) {
            *off2 = t->off; *where = s0 + b1 * BLOCK; return 1;
        }
        if (exact_find(&t->w, t->ch, s0 + b1 * BLOCK, b2 >= 0 ? s0 + b2 * BLOCK : -1, bw, t->bc, t->off, 15 * 48000, t->tol, off2)) {
            *where = s0 + b1 * BLOCK; return 1;
        }
    }
    return 0;
}

#define WWIN 4800                 // the walk judges its place every 100 ms
static void walk_win(trk_t *t, int64_t pos, long n, int32_t *A, int32_t *Bv, int depth) {
    if (pos + n <= t->skipUntil) { t->prevA = A[n - 1]; return; }      // audio the backup dropped: reported as the skip
    if (pos < t->skipUntil) { long s = (long)(t->skipUntil - pos); walk_win(t, pos + s, n - s, A + s, Bv + s, depth); return; }
    wav_t *bw = &B[t->bf].w; long first;
    long got = wav_read(bw, pos + t->off, n, t->bc, Bv, &first);
    long vlo = first, vhi = first + got, thr = dist_thr(t);
    long dist = 0, bad = 0, badMz = 0, badBz = 0;
    for (long i = 0; i < n; i++) {
        int dd = labs(A[i]) > thr;
        if (i < vlo || i >= vhi) { dist += dd; continue; }
        if (dd || labs(Bv[i]) > thr) dist++;
        if (labs((long)A[i] - Bv[i]) > t->tol) { bad++; if (A[i] == 0) badMz++; if (Bv[i] == 0) badBz++; }
    }
    // where the alignment stops holding: 48 of 64 samples off, in audio that can tell places apart
    long j = -1;
    if (bad >= 48 && badMz * 10 < bad * 9 && badBz * 10 < bad * 9) {
        for (long i = vlo; i + 64 <= vhi && j < 0; i++) {
            if (labs((long)A[i] - Bv[i]) <= t->tol) continue;
            long m = 0, dd = 0; for (long k = i; k < i + 64; k++) { if (labs((long)A[k] - Bv[k]) > t->tol) m++; if (labs(A[k]) > thr || labs(Bv[k]) > thr) dd++; }
            if (m >= 48 && dd >= 32) j = i;
        }
        if (j < 0 && got < n && dist > n / 20) j = vhi;                 // the backup file ends here
    }
    int lost = dist > n / 20 && (bad > (vhi - vlo) / 2 || got == 0) && badMz * 10 < bad * 9 && badBz * 10 < bad * 9;
    if (j >= 0 && t->state == 1 && depth < 8 && pos + j >= t->refindAfter) {
        int64_t off2 = t->off, where;
        int got2 = refind(t, pos + j, &off2, &where);
        if (!got2 || off2 == t->off) t->refindAfter = pos + j + 48000;       // nothing moved: look again a second on
        if (got2 && off2 != t->off) {
            compare(t, pos, 0, j, A, Bv, vlo, vhi);
            end_run(t, pos + j); end_miss(t, pos + j);
            // d < 0: the backup dropped -d samples here (its audio jumps ahead): master [j, j-d) isn't in it.
            // d > 0: the backup holds d samples the master doesn't (the master jumps ahead).
            int64_t d = off2 - t->off;
            add_event(t, d < 0 ? K_BACKUP_SKIP : K_MASTER_SKIP, pos + j, pos + j + (d < 0 ? -d : 0), (long)(d < 0 ? -d : d));
            flush_pend(t);
            t->off = off2;
            if (d < 0) t->skipUntil = pos + j - d;
            printf("{\"t\":%d,\"seg\":{\"at\":%lld,\"off\":%lld}}\n", t->id, (long long)(d < 0 ? pos + j - d : pos + j), (long long)off2);
            if (j < n) walk_win(t, pos + j, n - j, A + j, Bv + j, depth + 1);
            return;
        }
        (void)where;
    }
    if (lost && t->state == 1) {
        // Not in the backup near here: the backup doesn't have this audio.
        end_run(t, pos);
        for (long i = 0; i < n; i++) miss(t, pos + i, labs(A[i]) > SIGNAL);
        t->prevA = A[n - 1];
        return;
    }
    compare(t, pos, 0, n, A, Bv, vlo, vhi);
}
static void walk_chunk(trk_t *t, int64_t pos, long n, int32_t *A, int32_t *Bv, int depth) {
    for (long s = 0; s < n; s += WWIN) walk_win(t, pos + s, n - s < WWIN ? n - s : WWIN, A + s, Bv + s, depth);
}

static int cmd_take(void) {
    char line[4400]; int pairOnly = 0;
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        if (!strncmp(line, "tol ", 4)) baseTol = atol(line + 4);
        else if (!strncmp(line, "mode ", 5)) pairOnly = !strcmp(line + 5, "pair");
        else if (!strncmp(line, "backup ", 7) && nb < MAXB) {
            bfile_t *b = &B[nb]; memset(b, 0, sizeof *b);
            int used = 0;
            if (sscanf(line + 7, "%d %n", &b->idx, &used) < 1 || !used) continue;
            snprintf(b->path, sizeof b->path, "%s", line + 7 + used);
            nb++;
        } else if (!strncmp(line, "env ", 4) && nb > 0) {
            snprintf(B[nb - 1].envPath, sizeof B[nb - 1].envPath, "%s", line + 4);
        } else if (!strncmp(line, "track ", 6) && nt < MAXT) {
            trk_t *t = &T[nt]; memset(t, 0, sizeof *t);
            long long off; int used = 0;
            if (sscanf(line + 6, "%d %d %d %d %lld %n", &t->id, &t->ch, &t->hb, &t->hc, &off, &used) < 5) continue;
            t->hoff = off; snprintf(t->path, sizeof t->path, "%s", line + 6 + used);
            nt++;
        }
    }
    // open masters, envelopes
    for (int i = 0; i < nt; i++) {
        trk_t *t = &T[i]; char err[128];
        if (wav_open(&t->w, t->path, err, sizeof err) || t->ch >= t->w.ch) {
            printf("{\"t\":%d,\"error\":", t->id); jstr(t->ch >= t->w.ch && t->w.f ? "no such channel" : err); printf("}\n");
            continue;
        }
        t->ok = 1; master_env(t);
        if (t->spot1 < 0) t->state = 3;
        printf("{\"p\":%.4f,\"stage\":\"pairing\"}\n", 0.02 * (i + 1) / nt); fflush(stdout);
    }
    // 1. hints from earlier takes
    for (int i = 0; i < nt; i++) {
        trk_t *t = &T[i]; if (!t->ok || t->hb < 0) continue;
        int bf = find_bidx(t->hb); if (bf < 0) continue;
        if (t->state == 3) { if (!bopen(&B[bf]) && t->hc < B[bf].w.ch) { t->state = 4; t->bf = bf; t->bc = t->hc; t->off = t->hoff; t->tol = tol_for(&t->w, &B[bf].w); } continue; }
        try_pair(t, bf, t->hc, t->hoff, 2 * 48000);
    }
    // 2. family: a track already found tells where this take is in that backup file; 3. full search
    for (;;) {
        for (int i = 0; i < nt; i++) {
            trk_t *t = &T[i]; if (!t->ok || t->state != 0) continue;
            for (int j = 0; j < nt && t->state == 0; j++) {
                trk_t *f = &T[j]; if (f->state != 1) continue;
                bfile_t *b = &B[f->bf]; if (bopen(b)) continue;
                // where f's offset is known to hold (its own spot), then this track's own loudest spot further out
                int64_t s1, s2; spots_near(t, f->spot1, &s1, &s2);
                if (t->hb >= 0 && find_bidx(t->hb) == f->bf && try_pair_at(t, f->bf, t->hc, f->off, 4800, s1, s2)) break;
                for (int c = 0; c < b->w.ch && t->state == 0; c++) try_pair_at(t, f->bf, c, f->off, 4800, s1, s2);
                for (int c = 0; c < b->w.ch && t->state == 0; c++) try_pair(t, f->bf, c, f->off, 15 * 48000);
            }
        }
        int loud = -1; float le = 0;
        for (int i = 0; i < nt; i++) {
            trk_t *t = &T[i]; if (!t->ok || t->state != 0 || t->spot1 < 0) continue;
            float e = t->fine[t->spot1 / BLOCK]; if (e > le) { le = e; loud = i; }
        }
        if (loud < 0) break;
        fft_search(&T[loud], 1);
        if (T[loud].state == 0) T[loud].state = 5;               // searched, nothing: don't search it again
    }
    for (int i = 0; i < nt; i++) if (T[i].state == 5) T[i].state = 0;
    // The offset found holds at the spot it was found; the walk starts at sample 0. Find the offset that holds at
    // the first audio that can tell places apart (a backup skip between there and the spot moves it), within ±15 s.
    // Near the take's own offset (the median of its tracks'): a track paired at a repeated buffer is put back in line.
    int64_t offs[MAXT]; int no = 0;
    for (int i = 0; i < nt; i++) if (T[i].state == 1) offs[no++] = T[i].off;
    for (int i = 1; i < no; i++) for (int k = i; k > 0 && offs[k] < offs[k - 1]; k--) { int64_t x = offs[k]; offs[k] = offs[k - 1]; offs[k - 1] = x; }
    for (int i = 0; i < nt; i++) {
        trk_t *t = &T[i]; if (t->state != 1) continue;
        int64_t keep = t->off, off, where;
        if (no >= 3 && llabs(offs[no / 2] - t->off) < 15 * 48000) t->off = offs[no / 2];
        if (refind(t, 0, &off, &where)) t->off = off; else t->off = keep;
    }
    for (int i = 0; i < nt; i++) if (T[i].ok) pair_print(&T[i]);
    printf("{\"p\":0.05,\"stage\":\"verifying\"}\n"); fflush(stdout);
    if (pairOnly) return 0;

    int64_t maxF = 0;
    for (int i = 0; i < nt; i++) {
        trk_t *t = &T[i];
        if (!t->ok) continue;
        if ((t->state == 1 || t->state == 4) && t->w.frames > maxF) maxF = t->w.frames;
        if (t->state == 1 || t->state == 4) printf("{\"t\":%d,\"seg\":{\"at\":0,\"off\":%lld}}\n", t->id, (long long)t->off);
    }
    int32_t *A = malloc(sizeof(int32_t) * CHUNK), *Bv = malloc(sizeof(int32_t) * CHUNK);
    double lastP = 0;
    for (int64_t pos = 0; pos < maxF; pos += CHUNK) {
        for (int i = 0; i < nt; i++) {
            trk_t *t = &T[i];
            if (!t->ok || !(t->state == 1 || t->state == 4) || pos >= t->w.frames) continue;
            long n = (long)(t->w.frames - pos < CHUNK ? t->w.frames - pos : CHUNK), first;
            wav_read(&t->w, pos, n, t->ch, A, &first);
            walk_chunk(t, pos, n, A, Bv, 0);
            if (pos + n >= t->w.frames) {
                end_run(t, t->w.frames); end_miss(t, t->w.frames); flush_pend(t);
                printf("{\"t\":%d,\"done\":{\"compared\":%lld,\"mismatched\":%lld,\"events\":%ld}}\n", t->id,
                       (long long)t->compared, (long long)t->mismatched, t->events);
            }
        }
        double p = 0.05 + 0.95 * (double)(pos + CHUNK < maxF ? pos + CHUNK : maxF) / (double)maxF;
        if (p - lastP >= 0.002) { printf("{\"p\":%.4f}\n", p); fflush(stdout); lastP = p; }
    }
    printf("{\"p\":1}\n");
    return 0;
}

// --------------------------------------------------------------------------------------------- quick
static const bfile_t *qB; static int qC; static long qL;     // the quick walk's backup channel and place, for checks
/// A dropout is only claimed where the place is sure on both sides of it (envelopes agree around it).
static int quick_sure(trk_t *t, long k0, long k1) {
    long Ldummy;
    for (int side = 0; side < 2; side++) {
        long a = side ? k1 + 2 : k0 - 52, n = 50;
        if (a < 0 || a + n > t->nfine || a + qL < 0 || a + qL + n > (long)qB->env.blocks) continue;
        double m = 0, v = 0; for (long i = 0; i < n; i++) m += t->fine[a + i]; m /= n;
        for (long i = 0; i < n; i++) v += (t->fine[a + i] - m) * (t->fine[a + i] - m);
        if (v < 4.0 * n) continue;                                   // too steady to judge: no objection
        if (ncc_fine(t, a, n, qB, qC, a + qL, 0, &Ldummy) < 0.5) return 0;   // aligned ≈ 0.8+, misaligned ≈ 0 or below
    }
    return 1;
}
static void quick_event(trk_t *t, const char *kind, long k0, long k1) {
    if (strstr(kind, "dropout") && !quick_sure(t, k0, k1)) return;
    if (++t->events > 2000) return;
    printf("{\"t\":%d,\"qev\":{\"kind\":\"%s\",\"start\":%lld,\"len\":%lld}}\n", t->id, kind, (long long)k0 * BLOCK, (long long)(k1 - k0) * BLOCK);
}

static int cmd_quick(void) {
    char line[4400];
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        int used = 0;
        if (!strncmp(line, "backup ", 7) && nb < MAXB) {
            bfile_t *b = &B[nb]; memset(b, 0, sizeof *b);
            if (sscanf(line + 7, "%d %n", &b->idx, &used) < 1 || !used) continue;
            snprintf(b->path, sizeof b->path, "%s", line + 7 + used); nb++;
        } else if (!strncmp(line, "env ", 4) && nb > 0) snprintf(B[nb - 1].envPath, sizeof B[nb - 1].envPath, "%s", line + 4);
        else if (!strncmp(line, "track ", 6) && nt < MAXT) {
            trk_t *t = &T[nt]; memset(t, 0, sizeof *t); long long off;
            if (sscanf(line + 6, "%d %d %d %d %lld %n", &t->id, &t->ch, &t->hb, &t->hc, &off, &used) < 5) continue;
            t->hoff = off; snprintf(t->path, sizeof t->path, "%s", line + 6 + used); nt++;
        } else if (!strncmp(line, "tenv ", 5) && nt > 0) snprintf(T[nt - 1].tenv, sizeof T[nt - 1].tenv, "%s", line + 5);
    }
    for (int i = 0; i < nb; i++) bload_env(&B[i]);
    for (int i = 0; i < nt; i++) {
        trk_t *t = &T[i]; env_t me;
        if (env_load(t->tenv, &me) || t->ch >= (int)me.ch) { printf("{\"t\":%d,\"error\":\"no envelope\"}\n", t->id); continue; }
        t->nfine = (long)me.blocks; t->fine = malloc(sizeof(float) * (t->nfine + 1));
        for (long k = 0; k < t->nfine; k++) t->fine[k] = me.e[k * me.ch + t->ch];
        free(me.e);
        if (wav_open(&t->w, t->path, (char[128]){0}, 128)) { printf("{\"t\":%d,\"error\":\"can't read\"}\n", t->id); continue; }
        t->ok = 1;
        float mx = 0; for (long k = 0; k < t->nfine; k++) if (t->fine[k] > mx) mx = t->fine[k];
        if (mx < SIG_DB) { t->state = 3; pair_print(t); continue; }
        // a hint from an earlier take: the envelope must agree around it
        int bf = t->hb >= 0 ? find_bidx(t->hb) : -1;
        if (bf >= 0 && B[bf].env.e && t->hc < (int)B[bf].env.ch) {
            long w = t->nfine < 60000 ? t->nfine : 60000, ws = 0; long Lf;
            double r = ncc_fine(t, ws, w, &B[bf], t->hc, (long)(t->hoff / BLOCK), 50, &Lf);
            if (r > 0.9) { t->state = 2; t->bf = bf; t->bc = t->hc; t->off = (int64_t)Lf * BLOCK; t->r = r; }
        }
        if (t->state != 2) fft_search(t, 0);
        pair_print(t);
        if (t->state != 2) continue;
        // compare in 5 s windows, following the backup's place (a backup skip moves it): one side ≥ 10 dB below the
        // other's quietest neighbour, while that side has signal
        const bfile_t *b = &B[t->bf]; long L = (long)(t->off / BLOCK), run0 = -1, runB0 = -1;
        qB = b; qC = t->bc;
        const long WIN = 100; float hi = SIG_DB + 10, gap = 10;
        for (long w0 = 1; w0 + 1 < t->nfine; w0 += WIN) {
            long wn = t->nfine - 1 - w0 < WIN ? t->nfine - 1 - w0 : WIN;
            double mv = 0, mm = 0; for (long k = 0; k < wn; k++) mm += t->fine[w0 + k]; mm /= wn > 0 ? wn : 1;
            for (long k = 0; k < wn; k++) mv += (t->fine[w0 + k] - mm) * (t->fine[w0 + k] - mm);
            int unsure = 0;
            if (wn >= 50 && mv > 4.0 * wn) {                                   // enough movement to judge the place
                long Lc; double r = ncc_fine(t, w0, wn, b, t->bc, w0 + L, 0, &Lc);   // the place held so far
                long Lnear; double rn = ncc_fine(t, w0, wn, b, t->bc, w0 + L, 60, &Lnear);
                int better = rn > 0.9 && rn > r + 0.1;
                if (r < 0.8 || better) {                                       // lost, or clearly better nearby
                    long Ln = Lnear; double r2 = rn;
                    if (!better) r2 = ncc_fine(t, w0, wn, b, t->bc, w0 + L, 1500, &Ln);
                    Ln -= w0;                                                   // ncc_fine answers a backup block: back to a lag
                    if (r2 > 0.9 && Ln != L) {
                        printf("{\"t\":%d,\"qseg\":{\"at\":%lld,\"off\":%lld}}\n", t->id, (long long)w0 * BLOCK, (long long)Ln * BLOCK);
                        // where the old place stopped fitting (3 blocks in a row more than 3 dB apart), from the window before
                        long at = w0;
                        for (long k = w0 - WIN > 1 ? w0 - WIN : 1; k + 3 < w0 + wn; k++) {
                            int off3 = 1;
                            for (int d = 0; d < 3 && off3; d++) { long j = k + d + L; off3 = j >= 0 && j < (long)b->env.blocks && fabsf(t->fine[k + d] - b->env.e[j * b->env.ch + t->bc]) > 3; }
                            if (off3) { at = k; break; }
                        }
                        // backup = master + off: a smaller offset means the backup dropped audio here
                        quick_event(t, Ln < L ? "backup_skip" : "master_skip", at, at + labs(Ln - L));
                        L = Ln;
                    }
                    unsure = 1;                                                // the skip is somewhere in here: no dropout claims
                }
            }
            qL = L;
            for (long k = w0; k < w0 + wn; k++) {
                long j = k + L; int mDip = 0, bDip = 0;
                if (unsure) { if (run0 >= 0) { quick_event(t, "master_dropout", run0, k); run0 = -1; } if (runB0 >= 0) { quick_event(t, "backup_dropout", runB0, k); runB0 = -1; } continue; }
                // two blocks either side on the other recording: the place is only known to ±1 block
                if (j >= 2 && j + 2 < (long)b->env.blocks && k >= 2 && k + 2 < t->nfine) {
                    float bmin = 1e9f, mmin = 1e9f;
                    for (int d = -2; d <= 2; d++) { bmin = fminf(bmin, b->env.e[(j + d) * b->env.ch + t->bc]); mmin = fminf(mmin, t->fine[k + d]); }
                    mDip = bmin > hi && t->fine[k] < bmin - gap;
                    bDip = mmin > hi && b->env.e[j * b->env.ch + t->bc] < mmin - gap;
                }
                if (mDip && run0 < 0) run0 = k; else if (!mDip && run0 >= 0) { quick_event(t, "master_dropout", run0, k); run0 = -1; }
                if (bDip && runB0 < 0) runB0 = k; else if (!bDip && runB0 >= 0) { quick_event(t, "backup_dropout", runB0, k); runB0 = -1; }
            }
        }
        if (run0 >= 0) quick_event(t, "master_dropout", run0, t->nfine - 1);
        if (runB0 >= 0) quick_event(t, "backup_dropout", runB0, t->nfine - 1);
        printf("{\"t\":%d,\"qdone\":{\"blocks\":%ld}}\n", t->id, t->nfine); fflush(stdout);
    }
    return 0;
}

// -------------------------------------------------------------------------------------------- repair
static int cmd_repair(void) {
    char line[4400], mPath[2048] = "", bPath[2048] = "", out[2048] = "";
    int mch = 0, bch = 0, modeMaster = 1; int64_t cs = 0, ce = 0; uint64_t tref = 0;
    static int64_t segAt[MAXSEG], segOff[MAXSEG]; int nseg = 0;
    static int64_t sp[MAXSEG][2]; int nsp = 0;
    static int64_t ms[MAXSEG][2]; int nms = 0;
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        int used = 0; long long a, b;
        if (sscanf(line, "master %d %n", &mch, &used) == 1 && used) snprintf(mPath, sizeof mPath, "%s", line + used);
        else if (sscanf(line, "backup %d %n", &bch, &used) == 1 && used) snprintf(bPath, sizeof bPath, "%s", line + used);
        else if (sscanf(line, "seg %lld %lld", &a, &b) == 2 && nseg < MAXSEG) { segAt[nseg] = a; segOff[nseg++] = b; }
        else if (sscanf(line, "miss %lld %lld", &a, &b) == 2 && nms < MAXSEG) { ms[nms][0] = a; ms[nms++][1] = a + b; }
        else if (sscanf(line, "span %lld %lld", &a, &b) == 2 && nsp < MAXSEG) { sp[nsp][0] = a; sp[nsp++][1] = a + b; }
        else if (sscanf(line, "clip %lld %lld", &a, &b) == 2) { cs = a; ce = b; }
        else if (!strncmp(line, "mode ", 5)) modeMaster = strcmp(line + 5, "backup") != 0;
        else if (sscanf(line, "tref %lld", &a) == 1) tref = (uint64_t)a;
        else if (sscanf(line, "tol %lld", &a) == 1) baseTol = (long)a;
        else if (!strncmp(line, "out ", 4)) snprintf(out, sizeof out, "%s", line + 4);
    }
#define FAIL(u, msg) do { printf("{\"ok\":false,\"unable\":%s,\"reason\":", (u) ? "true" : "false"); jstr(msg); printf("}\n"); return 1; } while (0)
    wav_t m, bw; char err[128];
    if (wav_open(&m, mPath, err, sizeof err)) FAIL(0, "can't read the master file");
    if (wav_open(&bw, bPath, err, sizeof err)) FAIL(1, "can't read the backup file");
    if (cs < 0) cs = 0; if (ce > m.frames) ce = m.frames;
    if (ce <= cs || !out[0]) FAIL(0, "nothing to write");
    long tol = tol_for(&m, &bw);
    // the format of the clip: the master's, or the backup's for a backup repair
    const wav_t *fmt = modeMaster ? &m : &bw; int fch = modeMaster ? mch : bch; (void)fch;
    long n = (long)(ce - cs);
    int32_t *mv = malloc(sizeof(int32_t) * n), *bv = calloc(n, sizeof(int32_t)); unsigned char *raw = malloc((size_t)n * 8), *outb = malloc((size_t)n * 8);
    long first;
    if (wav_read(&m, cs, n, mch, mv, &first) != n) FAIL(0, "the master file is shorter than expected");
    if (modeMaster && wav_read_raw(&m, cs, n, mch, raw) != n) FAIL(0, "can't read the master file");
    // backup samples through the piecewise offset (master mode, inside the spans only)
    char *want = calloc(n, 1);
    for (int k = 0; k < nsp; k++) for (int64_t i = sp[k][0]; i < sp[k][1]; i++) if (i >= cs && i < ce) want[i - cs] = 1;
    long replaced = 0;
    if (modeMaster) {
        for (long i = 0; i < n; i++) {
            if (!want[i]) continue;
            int64_t at = cs + i;
            for (int k = 0; k < nms; k++) if (at >= ms[k][0] && at < ms[k][1]) FAIL(1, "the backup has no audio there either");
            int s = -1; for (int k = 0; k < nseg; k++) if (segAt[k] <= at) s = k;
            if (s < 0) FAIL(1, "the backup's position isn't known there");
            int32_t v; long f;
            if (wav_read(&bw, at + segOff[s], 1, bch, &v, &f) != 1) FAIL(1, "the backup ends before this point");
            bv[i] = v; replaced++;
        }
        // nothing to gain if the backup holds the same digital silence (quiet audio, at any level, is still audio)
        long bsig = 0; for (long i = 0; i < n; i++) if (want[i] && bv[i] != 0) bsig++;
        if (replaced && bsig == 0) FAIL(1, "the backup has the same gap (digital silence there too)");
        for (long i = 0; i < n; i++) {
            if (want[i]) wav_encode(fmt, bv[i], outb + (size_t)i * fmt->bytesPer);
            else memcpy(outb + (size_t)i * fmt->bytesPer, raw + (size_t)i * fmt->bytesPer, fmt->bytesPer);
        }
    } else {
        for (long i = 0; i < n; i++) wav_encode(fmt, mv[i], outb + (size_t)i * fmt->bytesPer);
    }
    printf("{\"p\":0.25}\n"); fflush(stdout);
    char tmp[2100]; snprintf(tmp, sizeof tmp, "%s.part", out);
    wav_writer_t o;
    char desc[256]; snprintf(desc, sizeof desc, modeMaster ? "Reconcile: master repaired from the backup" : "Reconcile: backup repaired from the master");
    wav_t f2 = *fmt; f2.hasBext = m.hasBext; memcpy(f2.date, m.date, 11); memcpy(f2.time, m.time, 9);   // the master's date
    if (wav_writer_open(&o, tmp, &f2, tref, desc)) FAIL(0, "can't write the clip");
    for (long i = 0; i < n; i += 48000) {
        long k = n - i < 48000 ? n - i : 48000;
        if (wav_writer_put(&o, outb + (size_t)i * fmt->bytesPer, k)) { wav_writer_close(&o); remove(tmp); FAIL(0, "the disk refused the write (full?)"); }
    }
    if (wav_writer_close(&o) || rename(tmp, out)) { remove(tmp); FAIL(0, "can't finish the clip file"); }
    printf("{\"p\":0.5}\n"); fflush(stdout);
    // Verify what is on disk: inside the spans it must equal the backup, elsewhere the master.
    wav_t c;
    if (wav_open(&c, out, err, sizeof err) || c.frames != n) FAIL(0, "the written clip doesn't read back");
    int32_t *cv = malloc(sizeof(int32_t) * n);
    wav_read(&c, 0, n, 0, cv, &first);
    long bad = 0, ctol = modeMaster ? tol : tol_for(&m, &bw);
    for (long i = 0; i < n; i++) {
        int32_t expect = (modeMaster && want[i]) ? bv[i] : mv[i];
        long t = (modeMaster && !want[i]) ? 0 : ctol;            // master audio is copied bit for bit
        if (labs((long)cv[i] - expect) > t) bad++;
    }
    wav_close(&c);
    printf("{\"p\":1}\n");
    if (bad) { remove(out); char msg[96]; snprintf(msg, sizeof msg, "the written clip differs in %ld samples", bad); FAIL(0, msg); }
    printf("{\"ok\":true,\"frames\":%ld,\"replaced\":%ld}\n", n, replaced);
    return 0;
}

// ---------------------------------------------------------------------------------------------- fill
#define FCTX 1024                 // audio either side that places a hole in a backup
#define EST_MAX 480               // the longest hole estimated (10 ms); longer ones need the real audio
// Gap-wise Janssen as recommended by Mokrý & Rajmic ("Tweaking autoregressive methods for inpainting of gaps in audio
// signals", EUSIPCO 2025): one AR model fitted by Burg to both sides of the gap, order 2048, 4096 samples either side.
// On this studio's vocals and room mics (60-sample holes cut into real takes) it beat the earlier autocorrelation fit
// (order 3 × gap, 2048 context) by 4-7 dB median error; more iterations or a longer context gained nothing.
// Job line to override: ar <context> <order, 0: 3 × the hole> <burg|lpc> <iterations>.
static long AR_N = 4096;
static int AR_ORDER = 2048, AR_BURG = 1, AR_ITER = 8;

/// Levinson-Durbin: prediction-error filter c[0..p] (c[0] = 1, e[n] = Σ c[k] x[n-k]) from autocorrelation r[0..p].
static void levinson(const double *r, int p, double *c) {
    double *t = malloc(sizeof(double) * (p + 1)), e = r[0];
    for (int k = 0; k <= p; k++) c[k] = 0;
    c[0] = 1;
    for (int m = 1; m <= p && e > 0; m++) {
        double acc = r[m]; for (int k = 1; k < m; k++) acc += c[k] * r[m - k];
        double kk = -acc / e;
        for (int k = 1; k < m; k++) t[k] = c[k] + kk * c[m - k];
        for (int k = 1; k < m; k++) c[k] = t[k];
        c[m] = kk; e *= 1 - kk * kk;
    }
    free(t);
}
/// Burg: prediction-error filter c[0..p] from x[0, M) (forward and backward errors both minimised: the same model fits
/// the stretch and its time-flipped self).
static void burg(const double *x, long M, int p, double *c) {
    double *f = malloc(sizeof(double) * M), *b = malloc(sizeof(double) * M), *t = malloc(sizeof(double) * (p + 1));
    memcpy(f, x, sizeof(double) * M); memcpy(b, x, sizeof(double) * M);
    for (int k = 0; k <= p; k++) c[k] = 0;
    c[0] = 1;
    for (int m = 1; m <= p && m < M; m++) {
        double num = 0, den = 0;
        for (long n = m; n < M; n++) { num += f[n] * b[n - 1]; den += f[n] * f[n] + b[n - 1] * b[n - 1]; }
        if (den <= 0) break;
        double k = -2 * num / den;
        for (int i = 0; i <= m; i++) t[i] = c[i] + k * (m - i >= 0 ? c[m - i] : 0);
        for (int i = 0; i <= m; i++) c[i] = t[i];
        for (long n = M - 1; n >= m; n--) { double fo = f[n]; f[n] = fo + k * b[n - 1]; b[n] = b[n - 1] + k * fo; }
    }
    free(f); free(b); free(t);
}
/// Cholesky solve of G x = b (G symmetric positive definite, n×n, overwritten). 0 = solved.
static int chol_solve(double *G, double *b, int n) {
    for (int j = 0; j < n; j++) {
        double d = G[j * n + j]; for (int k = 0; k < j; k++) d -= G[j * n + k] * G[j * n + k];
        if (d <= 0) return -1;
        d = sqrt(d); G[j * n + j] = d;
        for (int i = j + 1; i < n; i++) { double v = G[i * n + j]; for (int k = 0; k < j; k++) v -= G[i * n + k] * G[j * n + k]; G[i * n + j] = v / d; }
    }
    for (int i = 0; i < n; i++) { double v = b[i]; for (int k = 0; k < i; k++) v -= G[i * n + k] * b[k]; b[i] = v / G[i * n + i]; }
    for (int i = n - 1; i >= 0; i--) { double v = b[i]; for (int k = i + 1; k < n; k++) v -= G[k * n + i] * b[k]; b[i] = v / G[i * n + i]; }
    return 0;
}
/// Janssen's interpolation of a gap: x holds nl known samples, len unknown, nr known. Repeatedly fit an AR model to
/// the whole stretch (the gap as estimated so far) and choose the gap samples that minimise its prediction error.
static void ar_fill(const double *L, long nl, const double *R, long nr, long len, double *out) {
    int p = AR_ORDER ? AR_ORDER : (int)(3 * len);
    if (!AR_ORDER) { if (p > 256) p = 256; if (p < 16) p = 16; }
    long M = nl + len + nr;
    if (p >= M / 2) p = (int)(M / 2);
    double *x = malloc(sizeof(double) * M), *r = malloc(sizeof(double) * (p + 1)), *c = malloc(sizeof(double) * (p + 1));
    double *e0 = malloc(sizeof(double) * M), *G = malloc(sizeof(double) * len * len), *rb = malloc(sizeof(double) * (p + 1)), *rhs = malloc(sizeof(double) * len);
    for (long i = 0; i < nl; i++) x[i] = L[i];
    for (long i = 0; i < len; i++) x[nl + i] = 0;
    for (long i = 0; i < nr; i++) x[nl + len + i] = R[i];
    for (int it = 0; it < AR_ITER; it++) {
        if (AR_BURG) burg(x, M, p, c);
        else {
            for (int k = 0; k <= p; k++) { double v = 0; for (long i = k; i < M; i++) v += x[i] * x[i - k]; r[k] = v; }
            r[0] = r[0] * (1 + 1e-7) + 1e-9;
            levinson(r, p, c);
        }
        for (int d = 0; d <= p; d++) { double v = 0; for (int k = 0; k + d <= p; k++) v += c[k] * c[k + d]; rb[d] = v; }
        // e0: the prediction error with the gap at zero, n from p on
        for (long i = 0; i < len; i++) x[nl + i] = 0;
        for (long n = p; n < M; n++) { double v = 0; for (int k = 0; k <= p; k++) v += c[k] * x[n - k]; e0[n] = v; }
        for (long i = 0; i < len; i++) {
            for (long j = 0; j < len; j++) { long d = labs(i - j); G[i * len + j] = d <= p ? rb[d] : 0; }
            double v = 0; long u = nl + i;
            for (int k = 0; k <= p; k++) if (u + k < M && u + k >= p) v += c[k] * e0[u + k];
            rhs[i] = -v;
        }
        if (chol_solve(G, rhs, (int)len)) break;
        for (long i = 0; i < len; i++) x[nl + i] = rhs[i];
    }
    for (long i = 0; i < len; i++) out[i] = x[nl + i];
    free(x); free(r); free(c); free(e0); free(G); free(rb); free(rhs);
}

static int cmd_fill(void) {
    char line[4400], mPath[2048] = "", out[2048] = "";
    int mch = 0, est = 1; int64_t cs = 0, ce = 0; uint64_t tref = 0;
    static int64_t hs[MAXSEG][2]; int nh = 0;
    typedef struct { int ch; int64_t off; long radius; char path[2048]; } cand_t;
    static cand_t C[MAXB]; int nc = 0;
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        int used = 0; long long a, b; int c; long rr;
        if (sscanf(line, "master %d %n", &mch, &used) == 1 && used) snprintf(mPath, sizeof mPath, "%s", line + used);
        else if (sscanf(line, "hole %lld %lld", &a, &b) == 2 && nh < MAXSEG) { hs[nh][0] = a; hs[nh++][1] = a + b; }
        else if (sscanf(line, "cand %d %lld %ld %n", &c, &a, &rr, &used) == 3 && used && nc < MAXB) {
            C[nc].ch = c; C[nc].off = a; C[nc].radius = rr; snprintf(C[nc].path, sizeof C[nc].path, "%s", line + used); nc++;
        }
        else if (sscanf(line, "clip %lld %lld", &a, &b) == 2) { cs = a; ce = b; }
        else if (sscanf(line, "tref %lld", &a) == 1) tref = (uint64_t)a;
        else if (sscanf(line, "est %d", &c) == 1) est = c;
        else if (!strncmp(line, "ar ", 3)) { char m[16] = ""; long cx = AR_N; int o = AR_ORDER, it = AR_ITER;
            if (sscanf(line + 3, "%ld %d %15s %d", &cx, &o, m, &it) >= 1) { AR_N = cx > 256 ? cx : 256; AR_ORDER = o; AR_BURG = !strcmp(m, "burg"); AR_ITER = it > 0 ? it : 1; } }
        else if (!strncmp(line, "out ", 4)) snprintf(out, sizeof out, "%s", line + 4);
    }
    wav_t m; char err[128];
    if (wav_open(&m, mPath, err, sizeof err)) FAIL(0, "can't read the master file");
    if (cs < 0) cs = 0; if (ce > m.frames) ce = m.frames;
    if (ce <= cs || !out[0] || !nh) FAIL(0, "nothing to write");
    long n = (long)(ce - cs), first;
    int32_t *mv = malloc(sizeof(int32_t) * n), *ov = malloc(sizeof(int32_t) * n); unsigned char *raw = malloc((size_t)n * 8), *outb = malloc((size_t)n * 8);
    char *want = calloc(n, 1);
    if (wav_read(&m, cs, n, mch, mv, &first) != n || wav_read_raw(&m, cs, n, mch, raw) != n) FAIL(0, "can't read the master file");
    memcpy(ov, mv, sizeof(int32_t) * n);
    static wav_t bw[MAXB]; static int bopenState[MAXB];          // 0 not tried, 1 open, -1 failed
    int nBackup = 0, nEst = 0, nNone = 0;
    for (int h = 0; h < nh; h++) {
        int64_t s = hs[h][0], e = hs[h][1]; long len = (long)(e - s);
        if (s < cs || e > ce || len <= 0) FAIL(0, "a hole lies outside the clip");
        // the master's audio either side
        int32_t *L = malloc(sizeof(int32_t) * AR_N), *R = malloc(sizeof(int32_t) * AR_N);
        wav_read(&m, s - AR_N, AR_N, mch, L, &first); wav_read(&m, e, AR_N, mch, R, &first);
        const int32_t *Lc = L + AR_N - FCTX, *Rc = R;              // the last/first FCTX samples
        const char *src = "none", *why = ""; int bestC = -1; int64_t bestOff = 0; int same = 0;
        int32_t *got = malloc(sizeof(int32_t) * len);
        for (int k = 0; k < nc && bestC < 0; k++) {
            if (!bopenState[k]) bopenState[k] = wav_open(&bw[k], C[k].path, err, sizeof err) ? -1 : 1;
            if (bopenState[k] < 0 || C[k].ch >= bw[k].ch || bw[k].rate != m.rate) continue;
            long ft = tol_for(&m, &bw[k]) / 16; if (ft < 4) ft = 4;            // the copies differ by an LSB or so
            long inf = 0; for (int i = 0; i < FCTX; i++) { if (labs(Lc[i]) > 2 * ft) inf++; if (labs(Rc[i]) > 2 * ft) inf++; }
            if (inf < 64) { why = "too little audio around it to find it in the backup"; continue; }
            long W = C[k].radius, span = len + 2 * W + 2 * FCTX;
            int32_t *y = malloc(sizeof(int32_t) * span); long f2;
            long g = wav_read(&bw[k], s - FCTX + C[k].off - W, span, C[k].ch, y, &f2);
            if (g <= 0) { free(y); continue; }
            int here = 0;
            for (long dl = 0; dl <= W && bestC < 0 && !here; dl++) for (int sg = 0; sg < (dl ? 2 : 1) && bestC < 0 && !here; sg++) {
                long d = sg ? -dl : dl, base = W + d;                 // y[base] ↔ master s - FCTX
                if (base < f2 || base + len + 2 * FCTX > f2 + g) continue;
                int ok = 1;
                for (int i = 0; i < FCTX && ok; i++) if (labs((long)Lc[i] - y[base + i]) > ft) ok = 0;
                for (int i = 0; i < FCTX && ok; i++) if (labs((long)Rc[i] - y[base + FCTX + len + i]) > ft) ok = 0;
                if (!ok) continue;
                long nz = 0; for (long i = 0; i < len; i++) { got[i] = y[base + FCTX + i]; if (got[i] != 0) nz++; }
                if (!nz) { same = here = 1; break; }                 // found, but the backup has the same hole
                bestC = k; bestOff = C[k].off + d;
            }
            free(y);
        }
        if (bestC >= 0) {
            for (long i = 0; i < len; i++) { ov[s - cs + i] = got[i]; want[s - cs + i] = 1; }
            src = "backup"; why = "sample-exact from the backup"; nBackup++;
        } else if (est && len <= EST_MAX) {
            double *dl = malloc(sizeof(double) * AR_N), *dr = malloc(sizeof(double) * AR_N), *o = malloc(sizeof(double) * len);
            for (int i = 0; i < AR_N; i++) { dl[i] = L[i]; dr[i] = R[i]; }
            ar_fill(dl, AR_N, dr, AR_N, len, o);
            for (long i = 0; i < len; i++) {
                double v = round(o[i]); if (v > 8388607) v = 8388607; if (v < -8388608) v = -8388608;
                ov[s - cs + i] = (int32_t)v; want[s - cs + i] = 1;
            }
            free(dl); free(dr); free(o);
            src = "estimate"; why = same ? "the backup has the same hole: estimated from the audio either side" : "not found sample-exact in the backup: estimated from the audio either side";
            nEst++;
        } else {
            nNone++;
            why = same ? "the backup has the same hole" : len > EST_MAX ? "not in the backup, and too long to estimate" : (*why ? why : "not found sample-exact in the backup");
        }
        printf("{\"hole\":{\"start\":%lld,\"len\":%ld,\"source\":\"%s\",\"why\":", (long long)s, len, src); jstr(why);
        if (bestC >= 0) printf(",\"cand\":%d,\"ch\":%d,\"off\":%lld", bestC, C[bestC].ch, (long long)bestOff);
        if (same) printf(",\"same\":true");
        printf("}}\n"); fflush(stdout);
        free(L); free(R); free(got);
    }
    if (!nBackup && !nEst) FAIL(1, nh == 1 ? "the hole can't be filled" : "none of the holes can be filled");
    printf("{\"p\":0.25}\n"); fflush(stdout);
    for (long i = 0; i < n; i++) {
        if (want[i]) wav_encode(&m, ov[i], outb + (size_t)i * m.bytesPer);
        else memcpy(outb + (size_t)i * m.bytesPer, raw + (size_t)i * m.bytesPer, m.bytesPer);
    }
    char tmp[2100]; snprintf(tmp, sizeof tmp, "%s.part", out);
    wav_writer_t o;
    const char *desc = nEst ? "Reconciler: dropout filled (estimated where no backup has it)" : "Reconciler: dropout filled from the backup";
    if (wav_writer_open(&o, tmp, &m, tref, desc)) FAIL(0, "can't write the clip");
    for (long i = 0; i < n; i += 48000) {
        long k = n - i < 48000 ? n - i : 48000;
        if (wav_writer_put(&o, outb + (size_t)i * m.bytesPer, k)) { wav_writer_close(&o); remove(tmp); FAIL(0, "the disk refused the write (full?)"); }
    }
    if (wav_writer_close(&o) || rename(tmp, out)) { remove(tmp); FAIL(0, "can't finish the clip file"); }
    // what is on disk: the fills exactly as computed, the master bit for bit everywhere else
    wav_t c;
    if (wav_open(&c, out, err, sizeof err) || c.frames != n) { remove(out); FAIL(0, "the written clip doesn't read back"); }
    int32_t *cv = malloc(sizeof(int32_t) * n); wav_read(&c, 0, n, 0, cv, &first); wav_close(&c);
    long bad = 0; for (long i = 0; i < n; i++) if (cv[i] != (want[i] ? ov[i] : mv[i])) bad++;
    if (bad) { remove(out); char msg[96]; snprintf(msg, sizeof msg, "the written clip differs in %ld samples", bad); FAIL(0, msg); }
    printf("{\"p\":1}\n{\"ok\":true,\"frames\":%ld,\"backup\":%d,\"estimate\":%d,\"none\":%d}\n", n, nBackup, nEst, nNone);
    return 0;
}

// ---- drive speed (F_NOCACHE: the disk, not the page cache)
static double now_s(void) { struct timeval tv; gettimeofday(&tv, NULL); return tv.tv_sec + tv.tv_usec / 1e6; }
static int cmd_rspeed(const char *file, long mb) {
    int fd = open(file, O_RDONLY); if (fd < 0) { printf("{\"ok\":false}\n"); return 1; }
    fcntl(fd, F_NOCACHE, 1);
    off_t size = lseek(fd, 0, SEEK_END), want = (off_t)mb << 20, at = size > want ? (size - want) / 2 : 0;
    at &= ~((off_t)(1 << 20) - 1);
    size_t cap = 8 << 20; char *buf = malloc(cap); off_t got = 0; double t0 = now_s();
    while (got < want) { ssize_t r = pread(fd, buf, cap, at + got); if (r <= 0) break; got += r; }
    double dt = now_s() - t0; close(fd); free(buf);
    printf("{\"ok\":true,\"mbps\":%.1f,\"bytes\":%lld}\n", dt > 0 ? got / 1e6 / dt : 0, (long long)got);
    return 0;
}
static int cmd_wspeed(const char *dir, long mb) {
    char path[4200]; snprintf(path, sizeof path, "%s/.reconcile-speed-%d.tmp", dir, (int)getpid());
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600); if (fd < 0) { printf("{\"ok\":false}\n"); return 1; }
    fcntl(fd, F_NOCACHE, 1);
    size_t cap = 8 << 20; char *buf = malloc(cap); for (size_t i = 0; i < cap; i++) buf[i] = (char)(i * 2654435761u >> 24);
    off_t want = (off_t)mb << 20, put = 0; double t0 = now_s(); int ok = 1;
    while (put < want) { ssize_t w = write(fd, buf, cap); if (w <= 0) { ok = 0; break; } put += w; }
    fcntl(fd, F_FULLFSYNC); double dt = now_s() - t0; close(fd); unlink(path); free(buf);
    printf("{\"ok\":%s,\"mbps\":%.1f}\n", ok ? "true" : "false", dt > 0 ? put / 1e6 / dt : 0);
    return 0;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    if (argc >= 3 && !strcmp(argv[1], "probe")) return cmd_probe(argc, argv);
    if ((argc == 4 || argc == 5) && !strcmp(argv[1], "envelope")) return cmd_envelope(argv[2], argv[3], argc == 5 ? argv[4] : NULL);
    if (argc == 2 && !strcmp(argv[1], "quick")) return cmd_quick();
    if (argc == 2 && !strcmp(argv[1], "take")) return cmd_take();
    if (argc == 2 && !strcmp(argv[1], "repair")) return cmd_repair();
    if (argc == 2 && !strcmp(argv[1], "fill")) return cmd_fill();
    if (argc == 4 && !strcmp(argv[1], "rspeed")) return cmd_rspeed(argv[2], atol(argv[3]));
    if (argc == 4 && !strcmp(argv[1], "wspeed")) return cmd_wspeed(argv[2], atol(argv[3]));
    fprintf(stderr, "usage: reconcile-engine probe <file>... | envelope <file> <out> [copy] | take < job | quick < job | repair < job | fill < job\n");
    return 2;
}
