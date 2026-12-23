"""Engine test: synthetic master takes and a backup with known faults; checks pairing, every fault's kind and
place, the repair clip, and a backup that doesn't belong. Run: python3 -I test/engine_test.py"""
import json, os, random, struct, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(HERE, '..', 'engine', 'reconcile-engine')
R = 48000

def signal(seed, seconds):
    rnd = random.Random(seed); out = []
    n = int(seconds * R); amp = 0
    for i in range(n):
        if i % 4800 == 0: amp = rnd.choice([0.002, 0.02, 0.1, 0.3, 0.6]) * 8388607
        out.append(max(-8388608, min(8388607, int(rnd.gauss(0, 0.3) * amp))))
    return out

def write_wav(path, chans, tref=None, bits=24):
    n = len(chans[0]); ch = len(chans); bp = bits // 8
    data = bytearray(n * ch * bp)
    for c, x in enumerate(chans):
        for i, v in enumerate(x):
            o = (i * ch + c) * bp
            if bits == 24: data[o:o + 3] = (v & 0xFFFFFF).to_bytes(3, 'little')
            else: data[o:o + 2] = struct.pack('<h', max(-32768, min(32767, (v + 128) >> 8)))
    chunks = b''
    if tref is not None:
        b = bytearray(602); b[320:330] = b'2026-12-20'; b[330:338] = b'10:00:00'; b[338:346] = struct.pack('<Q', tref); b[346] = 1
        chunks += b'bext' + struct.pack('<I', len(b)) + bytes(b)
    fmt = struct.pack('<HHIIHH', 1, ch, R, R * ch * bp, ch * bp, bits)
    chunks += b'fmt ' + struct.pack('<I', 16) + fmt + b'data' + struct.pack('<I', len(data)) + bytes(data)
    with open(path, 'wb') as f: f.write(b'RIFF' + struct.pack('<I', 4 + len(chunks)) + b'WAVE' + chunks)

def read_wav24(path):
    d = open(path, 'rb').read(); i = 12; out = None; info = {}
    while i < len(d):
        cid, sz = d[i:i + 4], struct.unpack('<I', d[i + 4:i + 8])[0]
        if cid == b'bext': info['tref'] = struct.unpack('<Q', d[i + 8 + 338:i + 8 + 346])[0]
        if cid == b'data':
            raw = d[i + 8:i + 8 + sz]
            out = [int.from_bytes(raw[k:k + 3], 'little', signed=True) for k in range(0, len(raw), 3)]
            break
        i += 8 + sz + (sz & 1)
    return out, info

def run(args, stdin=None):
    p = subprocess.run([ENGINE] + args, input=stdin, capture_output=True, text=True, timeout=300)
    if p.returncode not in (0, 1): raise SystemExit(f'engine failed {args}: {p.stderr}')
    return [json.loads(l) for l in p.stdout.splitlines() if l.strip()]

fails = 0
def check(ok, what):
    global fails
    print(('ok   ' if ok else 'FAIL ') + what)
    if not ok: fails += 1

d = tempfile.mkdtemp(prefix='reconcile-test-')
take = 12.0
clean = [signal(1, take), signal(2, take), signal(3, take), [0] * int(take * R)]
names = ['KICK_01', 'SNARE_01', 'VOX_01', 'SPARE_01']
def line(x, a, n): return [(x[a - 1] * (n - k) + x[a + n] * (k + 1)) // (n + 1) for k in range(n)]
# a small concealed packet on KICK at 6.0 s: the real audio there bends only ±30 steps off the line (under the
# 64-step tolerance), the master holds the straight line
a2 = int(6.0 * R)
for k, v in enumerate(line(clean[0], a2, 6)): clean[0][a2 + k] = v + (30, -25, 28, -30, 22, -27)[k]
master = [list(x) for x in clean]
for i in range(int(3.0 * R), int(3.0 * R) + 32): master[0][i] = 0                 # master hole: 32 samples
a = int(5.0 * R)
for k, v in enumerate(line(master[1], a, 6)): master[1][a + k] = v                # concealed packet
for k, v in enumerate(line(master[0], a2, 6)): master[0][a2 + k] = v
TREF = 1_000_000
os.makedirs(f'{d}/master'); os.makedirs(f'{d}/backup'); os.makedirs(f'{d}/other')
for n, x in zip(names, master): write_wav(f'{d}/master/{n}.wav', [x], tref=TREF)

# backup: one 6-channel file, 30 s, the take at 7.3 s + 17 samples, VOX 813 samples later, and the recorder dropped
# 0.4 s at the take's 9.0 s on every channel
base = int(7.3 * R) + 17; L = 30 * R; drop_at, drop = int(9.0 * R), int(0.4 * R)
def place(src, lag):
    ch = signal(99 + lag, 30)[:L]
    body = src[:drop_at] + src[drop_at + drop:]
    for i, v in enumerate(body):
        if 0 <= base + lag + i < L: ch[base + lag + i] = v
    return ch
bk = [signal(50, 30), place(clean[2], 813), place(clean[0], 0), place(clean[1], 0), [0] * L, signal(51, 30)]
for i in range(int(7.0 * R), int(7.0 * R) + 2000): bk[1][base + 813 + i] = 0          # backup dropout on VOX
# the backup's own faults, the master right: a 6-sample spike on VOX at 2.0 s, and on SNARE at 4.0 s the backup holds
# a straight line where the master has real audio (the backup's recorder concealed): neither is the master's fault
for k in range(6): bk[1][base + 813 + int(2.0 * R) + k] += (40000, -52000, 61000, -45000, 50000, -38000)[k]
b4 = base + int(4.0 * R)
for k, v in enumerate(line(bk[3], b4, 6)): bk[3][b4 + k] = v
write_wav(f'{d}/backup/card.wav', bk)
write_wav(f'{d}/other/unrelated.wav', [signal(70, 30), signal(71, 30)])

probe = run(['probe', f'{d}/backup/card.wav', f'{d}/master/KICK_01.wav'])
check(probe[0]['channels'] == 6 and probe[0]['frames'] == L, 'probe reads the multichannel backup')
check(probe[1]['tref'] == TREF, 'probe reads the BWF time reference')
env = run(['envelope', f'{d}/backup/card.wav', f'{d}/card.env'])
check(env[-1].get('ok'), 'envelope written')
run(['envelope', f'{d}/other/unrelated.wav', f'{d}/other.env'])

def job(backups, hints=None, mode='verify'):
    s = f'mode {mode}\n' + ''.join(f'backup {i} {p}\nenv {e}\n' for i, (e, p) in enumerate(backups))
    for i, n in enumerate(names):
        h = (hints or {}).get(i, (-1, 0, 0))
        s += f'track {i} 0 {h[0]} {h[1]} {h[2]} {d}/master/{n}.wav\n'
    return s

out = run(['take'], job([(f'{d}/card.env', f'{d}/backup/card.wav')]))
pairs = {o['t']: o['pair'] for o in out if 'pair' in o}
check(pairs[0]['state'] == 'exact' and pairs[0]['ch'] == 2 and pairs[0]['off'] == base - 0, f'KICK paired exactly at ch 2, offset {base} ({pairs[0]})')
check(pairs[1]['state'] == 'exact' and pairs[1]['ch'] == 3, f'SNARE paired at ch 3 ({pairs[1]})')
check(pairs[2]['state'] == 'exact' and pairs[2]['ch'] == 1 and pairs[2]['off'] == base + 813, f'VOX paired with its 813-sample lag ({pairs[2]})')
check(pairs[3]['state'] == 'silent', f'silent track reported as silent ({pairs[3]})')
ev = {}
for o in out:
    if 'ev' in o: ev.setdefault(o['t'], []).append(o['ev'])
def has(t, kind, start, tol=2, length=None):
    for e in ev.get(t, []):
        if e['kind'] == kind and abs(e['start'] - start) <= tol and (length is None or abs(e['len'] - length) <= tol): return True
    return False
check(has(0, 'master_silence', 3 * R, 0, 32), f'KICK: 32-sample master hole found ({ev.get(0)})')
check(has(1, 'master_concealed', 5 * R, 0, 6), f'SNARE: concealed packet found, the master to blame ({ev.get(1)})')
check(has(0, 'master_concealed', 6 * R, 0, 6), f'KICK: concealed packet under the 64-step tolerance found ({ev.get(0)})')
check(not any(e['kind'] == 'master_concealed' for e in ev.get(2, [])), f'VOX: a spike on the backup is not the master’s concealment ({ev.get(2)})')
check(any(e['kind'] == 'master_differs' and abs(e['start'] - 2 * R) <= 6 for e in ev.get(2, [])), 'VOX: the backup spike is still reported as a difference')
check(not any(e['kind'] == 'master_concealed' and abs(e['start'] - 4 * R) < 480 for e in ev.get(1, [])), f'SNARE: the backup’s own straight line is not blamed on the master ({ev.get(1)})')
check(sum(e['kind'] == 'master_concealed' for t in ev for e in ev[t]) == 2, 'no other concealment found')
check(has(2, 'backup_silence', 7 * R, 0, 2000), f'VOX: backup dropout found ({ev.get(2)})')
for t in (0, 1, 2):
    check(any(e['kind'] == 'backup_skip' and abs(e['start'] - drop_at) <= 480 and e.get('amount') == drop for e in ev.get(t, [])),
          f'{names[t]}: backup skip of {drop} samples at 9.0 s')
    bad = [e for e in ev.get(t, []) if e['kind'] in ('master_differs', 'backup_missing') and e['start'] > drop_at - 480 and e['start'] < drop_at + drop + 480]
    check(not bad, f'{names[t]}: no false faults around the skip ({bad})')
segs = [o['seg'] for o in out if 'seg' in o and o['t'] == 0]
check(len(segs) == 2 and segs[1]['off'] == base - drop, f'KICK: offset follows the skip ({segs})')

# second pass with hints, as the next take would use: same result without a search
out2 = run(['take'], job([(f'{d}/card.env', f'{d}/backup/card.wav')], {i: (0, pairs[i].get('ch', 0), pairs[i].get('off', 0)) for i in range(3)}, mode='pair'))
check(all(o['pair']['state'] == 'exact' for o in out2 if 'pair' in o and o['t'] < 3), 'hints pair again')

# a backup that isn't this recording: nothing pairs (the app asks below its 30 % threshold)
out3 = run(['take'], job([(f'{d}/other.env', f'{d}/other/unrelated.wav')], mode='pair'))
check(all(o['pair']['state'] in ('none', 'silent') for o in out3 if 'pair' in o), 'unrelated backup: nothing pairs')

# repair the KICK hole with 1 s handles, then check the clip equals the clean recording there
cs, ce = 2 * R, 4 * R + 32
rep = f'master 0 {d}/master/KICK_01.wav\nbackup 2 {d}/backup/card.wav\nseg 0 {segs[0]["off"]}\nseg {segs[1]["at"]} {segs[1]["off"]}\n' \
      f'span {3 * R} 32\nclip {cs} {ce}\nmode master\ntref {TREF + cs}\nout {d}/KICK_fix.wav\n'
r = run(['repair'], rep)
check(r[-1].get('ok') and r[-1]['replaced'] == 32, f'repair clip written and verified ({r[-1]})')
clip, info = read_wav24(f'{d}/KICK_fix.wav')
check(clip == clean[0][cs:ce], 'repair clip equals the clean recording, handles included')
check(info.get('tref') == TREF + cs, 'repair clip carries its session position')
# a span that falls in the backup's skip can't be repaired from it
r = run(['repair'], rep.replace(f'span {3 * R} 32', f'span {drop_at + 100} 50').replace(f'clip {cs} {ce}', f'clip {drop_at - R} {drop_at + R}') +
        f'miss {drop_at} {drop}\n')
check(r[-1].get('ok') is False and r[-1].get('unable'), f'span inside the backup skip: unable ({r[-1]})')
# backup repair: the dropped 0.4 s rebuilt from the master, in the backup's format
r = run(['repair'], f'master 0 {d}/master/KICK_01.wav\nbackup 2 {d}/backup/card.wav\nclip {drop_at} {drop_at + drop}\nmode backup\ntref {TREF + drop_at}\nout {d}/card_fix.wav\n')
clip, _ = read_wav24(f'{d}/card_fix.wav')
check(r[-1].get('ok') and clip == master[0][drop_at:drop_at + drop], 'backup repair clip equals the master')

# one pass: the envelope and a byte-exact copy from the same read
env2 = run(['envelope', f'{d}/backup/card.wav', f'{d}/card2.env', f'{d}/card-copy.wav'])
check(env2[-1].get('ok') and env2[-1].get('copied'), 'envelope + copy in one pass')
check(open(f'{d}/backup/card.wav', 'rb').read() == open(f'{d}/card-copy.wav', 'rb').read(), 'the copy is byte-exact')
check(open(f'{d}/card.env', 'rb').read() == open(f'{d}/card2.env', 'rb').read(), 'the envelope is the same as without the copy')

# the quick look: envelopes only. VOX's 2000-sample backup dropout shows; the master's 32-sample hole is too short
for n in names: run(['envelope', f'{d}/master/{n}.wav', f'{d}/{n}.env'])
q = 'backup 0 ' + f'{d}/backup/card.wav' + '\nenv ' + f'{d}/card.env' + '\n' + ''.join(f'track {i} 0 -1 0 0 {d}/master/{n}.wav\ntenv {d}/{n}.env\n' for i, n in enumerate(names))
qo = run(['quick'], q)
qp = {o['t']: o['pair'] for o in qo if 'pair' in o}
qe = {}
for o in qo:
    if 'qev' in o: qe.setdefault(o['t'], []).append(o['qev'])
check(qp[2]['state'] == 'approx' and qp[2]['ch'] == 1 and abs(qp[2]['off'] - (base + 813)) <= 480, f'quick: VOX found within one block ({qp[2]})')
check(qp[0]['state'] == 'approx' and qp[0]['ch'] == 2, f'quick: KICK found ({qp[0]})')
check(qp[3]['state'] == 'silent', 'quick: silent track')
check(any(e['kind'] == 'backup_dropout' and abs(e['start'] - 7 * R) <= 960 for e in qe.get(2, [])), f'quick: VOX backup dropout flagged ({qe.get(2)})')
check(all(any(e['kind'] == 'backup_skip' and abs(e['start'] - drop_at) <= 2 * 4800 for e in qe.get(t, [])) for t in (0, 1, 2)), f'quick: the backup skip is seen on every track ({qe.get(0)})')
check(not any(e['kind'] in ('master_dropout', 'backup_dropout') for t in (0, 1) for e in qe.get(t, [])), f'quick: no false dropouts, the skip included ({qe.get(0)}, {qe.get(1)})')
# Real data, Dec 20: quiet room noise (about -95 dBFS), the only loud moment after a 5.44 s backup skip. The place
# found at the loud moment is wrong before the skip; the walk must start from the place that holds at sample 0 and
# see one skip, not thousands of "differs" in the quiet part.
rq = random.Random(77)
qm = [int(rq.gauss(0, 150)) for _ in range(30 * R)]
for k in range(20 * R, 30 * R, 4800):                      # playing from 0:20: 100 ms steps of changing level
    amp = rq.choice([0.003, 0.03, 0.1, 0.3, 0.5]) * 8388607
    for i in range(k, k + 4800): qm[i] = max(-8388608, min(8388607, int(rq.gauss(0, 0.3) * amp)))
pre = [int(rq.gauss(0, 150)) for _ in range(3 * R)]
SK, SKN = 12 * R, 261120
qb = pre + qm[:SK] + qm[SK + SKN:] + [int(rq.gauss(0, 150)) for _ in range(10 * R)]   # the card runs on after the take
write_wav(f'{d}/master/AMBI_02.wav', [qm], tref=TREF)
write_wav(f'{d}/backup/quiet.wav', [qb])
run(['envelope', f'{d}/backup/quiet.wav', f'{d}/quiet.env'])
qo = run(['take'], f'backup 0 {d}/backup/quiet.wav\nenv {d}/quiet.env\ntrack 0 0 -1 0 0 {d}/master/AMBI_02.wav\n')
evs = [o['ev'] for o in qo if 'ev' in o]
segs = [o['seg'] for o in qo if 'seg' in o]
check(segs and segs[0]['off'] == 3 * R, f'quiet start: the walk starts at the place that holds at sample 0 ({segs[:2]} {qo[:3]})')
check(len(evs) == 1 and evs[0]['kind'] == 'backup_skip' and abs(evs[0]['start'] - SK) <= 64 and evs[0]['amount'] == SKN, f'quiet track: one backup skip of {SKN} at 0:12, nothing else ({evs[:4]}, {len(evs)} events)')

print('all engine checks passed' if not fails else f'{fails} engine check(s) FAILED')
sys.exit(1 if fails else 0)
