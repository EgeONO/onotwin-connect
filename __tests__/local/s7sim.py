# A simulated S7 controller for s7.test.mjs, on this computer only. It is the server that comes
# with the python-snap7 package (pip install python-snap7); nothing of it ships with the collector.
#
#   python s7sim.py <port>
#
# It holds one data block (DB1, 64 bytes) and 24 bytes each of memory, inputs and outputs; the
# three areas hold the same bytes. It prints "ready" when it listens. A line
# "w <offset> <hex bytes>" on its input changes DB1; "q" ends it.
import struct
import sys

from snap7.server import Server
from snap7.type import SrvArea

port = int(sys.argv[1])

db1 = bytearray(64)
struct.pack_into('>h', db1, 0, 41)           # DB1,INT0
struct.pack_into('>f', db1, 2, 180.5)        # DB1,REAL2
db1[6] = 0b00000001                          # DB1,X6.0 on, DB1,X6.1 off
struct.pack_into('>i', db1, 8, 123456)       # DB1,DINT8
text = b'PRES-1'
db1[12] = 10                                 # DB1,S12.10: room for ten characters (12 to 23)
db1[13] = len(text)
db1[14:14 + len(text)] = text
struct.pack_into('>d', db1, 24, 45.125)      # DB1,LREAL24
# DB1,DTL32: 2026-12-19 08:30:00, a Saturday (year, month, day, weekday, hour, minute, second, nanoseconds)
struct.pack_into('>HBBBBBBI', db1, 32, 2026, 12, 19, 7, 8, 30, 0, 0)
db1[44:52] = bytes.fromhex('2612190830000007')   # DB1,DT44: the same moment, in BCD
db1[52] = 200                                # DB1,BYTE52
struct.pack_into('>H', db1, 54, 65000)       # DB1,WORD54
struct.pack_into('>I', db1, 56, 4000000000)  # DB1,DWORD56
db1[60] = ord('K')                           # DB1,CHAR60


def area():
    a = bytearray(24)
    struct.pack_into('>H', a, 0, 7)              # W0 = 7: bits 1.0, 1.1 and 1.2 on, 1.3 off
    struct.pack_into('>H', a, 2, 65000)          # W2 (as I2: -536)
    struct.pack_into('>I', a, 4, 4000000000)     # D4 (as DI4: -294967296)
    struct.pack_into('>f', a, 8, 2.5)            # R8
    a[12] = ord('A')                             # C12, B12 = 65
    struct.pack_into('>d', a, 16, 1.25)          # LR16
    return a


server = Server(log=False)
server.register_area(SrvArea.DB, 1, db1)
server.register_area(SrvArea.MK, 0, area())
server.register_area(SrvArea.PE, 0, area())
server.register_area(SrvArea.PA, 0, area())
server.start_to('127.0.0.1', port)
print('ready', flush=True)

for line in sys.stdin:
    parts = line.split()
    if not parts:
        continue
    if parts[0] == 'q':
        break
    if parts[0] == 'w' and len(parts) == 3:
        data = bytes.fromhex(parts[2])
        offset = int(parts[1])
        db1[offset:offset + len(data)] = data
        print('ok', flush=True)

server.stop()
