// Builds __tests__/sparkplugFixtures.json: Sparkplug B messages as bytes, written by the Eclipse
// Tahu encoder for JavaScript (the sparkplug-payload package), not by anything of the collector's.
// The collector's own reader (src/sparkplugB.mjs) is tested against these bytes.
//
// The package is test tooling only and stays out of the kit's package.json (it is EPL-2.0 and its
// protobufjs carries open advisories). To build the file again, in any empty folder:
//   npm install sparkplug-payload@1.0.3
//   node <kit>/__tests__/local/sparkplugFixtures.mjs <kit>/__tests__/sparkplugFixtures.json
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(join(process.cwd(), 'x.js'))
const sparkplug = require('sparkplug-payload').get('spBv1.0')
const version = require('sparkplug-payload/package.json').version
const at = Date.UTC(2026, 11, 19, 5, 30, 0)

const messages = {
  // a device's birth: every metric with its name, its alias number and its type
  birth: {
    timestamp: at, seq: 1, metrics: [
      { name: 'Motor/RPM', alias: 1, type: 'Int32', value: -70000 },
      { name: 'Sicaklik', alias: 2, type: 'Float', value: 180.5 },
      { name: 'Sayac', alias: 3, type: 'Int64', value: 123456 },
      { name: 'Calisiyor', alias: 4, type: 'Boolean', value: true },
      { name: 'Kalip', alias: 5, type: 'String', value: 'PRES-1' },
      { name: 'Kucuk', alias: 6, type: 'Int8', value: -5 },
      { name: 'Orta', alias: 7, type: 'Int16', value: -1234 },
      { name: 'Bayt', alias: 8, type: 'UInt8', value: 200 },
      { name: 'Sozcuk', alias: 9, type: 'UInt16', value: 65000 },
      { name: 'Buyuk', alias: 10, type: 'UInt32', value: 4000000000 },
      { name: 'CokBuyuk', alias: 11, type: 'UInt64', value: 9000000000000 },
      { name: 'Basinc', alias: 12, type: 'Double', value: 45.125 },
      { name: 'Baslangic', alias: 13, type: 'DateTime', value: at },
      { name: 'Not', alias: 14, type: 'Text', value: 'tamam' },
      { name: 'Eksi64', alias: 15, type: 'Int64', value: -5000000000 },
      { name: 'Bos', alias: 16, type: 'Int32', value: null },
      { name: 'Eski', alias: 17, type: 'Int32', value: 9, isHistorical: true },
      { name: 'Tablo', alias: 18, type: 'DataSet', value: { numOfColumns: 1, types: ['Int32'], columns: ['a'], rows: [[1]] } },
      { name: 'Sifir', alias: 19, type: 'Int32', value: 0 },
    ],
  },
  // data that names its metrics by alias number alone
  dataByAlias: { timestamp: at + 1000, seq: 2, metrics: [{ alias: 1, type: 'Int32', value: 1500 }, { alias: 2, type: 'Float', value: 181.25 }, { alias: 4, type: 'Boolean', value: false }] },
  // data that names its metrics
  dataByName: { timestamp: at + 2000, seq: 3, metrics: [{ name: 'Sicaklik', type: 'Float', value: 182.5 }, { name: 'Sayac', type: 'Int64', value: 123457 }] },
  // a second birth that gives the alias numbers to other metrics
  rebirth: { timestamp: at + 3000, seq: 0, metrics: [{ name: 'Sicaklik', alias: 1, type: 'Float', value: 20.5 }, { name: 'Motor/RPM', alias: 2, type: 'Int32', value: 900 }] },
  // a node's birth and death
  nodeBirth: { timestamp: at, seq: 0, metrics: [{ name: 'bdSeq', type: 'UInt64', value: 0 }, { name: 'Node Control/Rebirth', type: 'Boolean', value: false }, { name: 'Hat/Hiz', alias: 30, type: 'Double', value: 12.5 }] },
  death: { timestamp: at + 4000, metrics: [{ name: 'bdSeq', type: 'UInt64', value: 0 }] },
}

const out = { madeBy: `sparkplug-payload ${version}`, messages: {} }
for (const [name, payload] of Object.entries(messages)) out.messages[name] = Buffer.from(sparkplug.encodePayload(payload)).toString('hex')
writeFileSync(process.argv[2], `${JSON.stringify(out, null, 2)}\n`)
console.log(`${Object.keys(out.messages).length} messages written by ${out.madeBy}`)
