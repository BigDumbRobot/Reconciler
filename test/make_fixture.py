"""A small Pro Tools session and its backup, with known faults, for the service test.

  python3 -I test/make_fixture.py <dir>      prints the fixture's facts as JSON

<dir>/Session/Audio Files: two takes (KICK, SNARE, VOX, OH L/R stereo, a silent SPARE in take 1).
<dir>/Card: the backup, a 4-channel file (KICK, SNARE, OH L, OH R) and a mono VOX file, one continuous recording.
Faults: take 1 KICK 32-sample hole (red), take 1 OH L 100-sample hole (red; OH R clean: its stereo partner),
take 2 SNARE backup dropout (orange), take 2 VOX: the master dropped 0.2 s the backup has (red, can't be filled in place).
Dropouts found in the master itself: take 1 ROOM, a quiet track (about -85 dBFS) with a 32-sample hole the backup has
(room.wav: filled from it, sample-exact); take 2 BV with a 60-sample hole the backup has too (bv.wav: estimated)."""
import json, os, random, struct, sys

R = 48000
def signal(seed, seconds):
    rnd = random.Random(seed); out = []; amp = 0
    for i in range(int(seconds * R)):
        if i % 4800 == 0: amp = rnd.choice([0.002, 0.02, 0.1, 0.3, 0.6]) * 8388607
        out.append(max(-8388608, min(8388607, int(rnd.gauss(0, 0.3) * amp))))
    return out

def write_wav(path, chans, tref=None):
    n = len(chans[0]); ch = len(chans); data = bytearray(n * ch * 3)
    for c, x in enumerate(chans):
        for i, v in enumerate(x):
            o = (i * ch + c) * 3; data[o:o + 3] = (v & 0xFFFFFF).to_bytes(3, 'little')
    chunks = b''
    if tref is not None:
        b = bytearray(602); b[320:330] = b'2026-12-20'; b[330:338] = b'10:00:00'; b[338:346] = struct.pack('<Q', tref); b[346] = 1
        chunks += b'bext' + struct.pack('<I', len(b)) + bytes(b)
    chunks += b'fmt ' + struct.pack('<I', 16) + struct.pack('<HHIIHH', 1, ch, R, R * ch * 3, ch * 3, 24)
    chunks += b'data' + struct.pack('<I', len(data)) + bytes(data)
    with open(path, 'wb') as f: f.write(b'RIFF' + struct.pack('<I', 4 + len(chunks)) + b'WAVE' + chunks)

d = sys.argv[1]
af = os.path.join(d, 'Session', 'Audio Files'); card = os.path.join(d, 'Card')
os.makedirs(af, exist_ok=True); os.makedirs(card, exist_ok=True)
L = 45 * R
T1, T2 = 1_000_000, 1_000_000 + 22 * R          # session positions (BWF time reference)
B1 = 5 * R + 17                                  # take 1 starts here in the backup; take 2 at B1 + 22 s
names = ['KICK', 'SNARE', 'OH L', 'OH R', 'VOX']
backup = {n: signal(900 + i, 45) for i, n in enumerate(names)}
room = [int(v * 0.0007) for v in signal(950, 45)]
bv = signal(960, 45)
facts = {'T1': T1, 'T2': T2, 'B1': B1}
for take, (tref, at, secs) in enumerate([(T1, B1, 12), (T2, B1 + 22 * R, 10)], 1):
    for i, n in enumerate(names):
        clean = signal(take * 100 + i, secs)
        backup[n][at:at + len(clean)] = clean
        master = list(clean)
        if take == 1 and n == 'KICK': master[3 * R:3 * R + 32] = [0] * 32
        if take == 1 and n == 'KICK':                # a concealed packet: 6 lost samples drawn as a straight line
            a0, a1 = master[7 * R - 1], master[7 * R + 6]
            master[7 * R:7 * R + 6] = [(a0 * (6 - k) + a1 * (k + 1)) // 7 for k in range(6)]
        if take == 1 and n == 'OH L': master[4 * R:4 * R + 100] = [0] * 100
        if take == 2 and n == 'SNARE': backup[n][at + 2 * R:at + 2 * R + 2000] = [0] * 2000
        if take == 2 and n == 'VOX': master = master[:6 * R] + master[6 * R + 9600:]   # the master dropped 0.2 s
        base = n.replace(' L', '_0%d L' % take).replace(' R', '_0%d R' % take) if ' ' in n else '%s_0%d' % (n, take)
        write_wav(os.path.join(af, base + '.wav'), [master], tref=tref)
    if take == 1:
        write_wav(os.path.join(af, 'SPARE_01.wav'), [[0] * (12 * R)], tref=T1)
        rnd = random.Random(7); quiet = [int(rnd.gauss(0, 470)) or 1 for _ in range(secs * R)]   # about -85 dBFS
        room[at:at + len(quiet)] = quiet
        m = list(quiet); m[5 * R:5 * R + 32] = [0] * 32
        write_wav(os.path.join(af, 'ROOM_01.wav'), [m], tref=tref)
    if take == 2:
        clean = signal(777, secs); clean[3 * R:3 * R + 60] = [0] * 60        # the hole is in both: it came before them
        bv[at:at + len(clean)] = clean
        write_wav(os.path.join(af, 'BV_02.wav'), [clean], tref=tref)
write_wav(os.path.join(card, 'card.wav'), [backup['KICK'], backup['SNARE'], backup['OH L'], backup['OH R']])
write_wav(os.path.join(card, 'vox.wav'), [backup['VOX']])
write_wav(os.path.join(card, 'room.wav'), [room])
write_wav(os.path.join(card, 'bv.wav'), [bv])
print(json.dumps(facts))
