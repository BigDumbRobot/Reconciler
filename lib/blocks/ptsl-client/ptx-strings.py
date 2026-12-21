# ptx-strings: read a Pro Tools session file (.ptx), which is XOR-scrambled, and look for names in it (I/O paths,
# tracks). Independent re-implementation of the scheme the open-source ptformat project documents.
#   python3 -I ptx-strings.py "Session.ptx" [decoded-out.bin] ["name to look for" ...]
import sys
def unxor(b):
    b = bytearray(b); t, v = b[0x12], b[0x13]
    mul, neg = (53, False) if t == 0x01 else (11, True)
    d = next(i for i in range(256) if (i * mul) & 0xff == v)
    if neg: d = -d
    key = [(i * d) & 0xff for i in range(256)]
    for i in range(0x14, len(b)):
        b[i] ^= key[(i & 0xff) if t == 0x01 else ((i >> 12) & 0xff)]
    return bytes(b)
data = unxor(open(sys.argv[1], 'rb').read())
if len(sys.argv) > 2: open(sys.argv[2], 'wb').write(data)
import re
words = set(w.decode('latin1') for w in re.findall(rb'[ -~]{5,}', data))
for probe in sys.argv[3:]: print(probe, '->', any(probe.lower() in w.lower() for w in words))
print('sample', sorted(w for w in words if 'Out' in w or 'Bridge' in w)[:12])
