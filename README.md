# OnoTwin Connect

OnoTwin Connect is a free program that reads values from industrial data sources and hands them on in a standard form. You add a source, pick the values you want, and read them from a built-in MQTT server or over HTTP.

It only reads. It never writes to a source.

## What it reads

| Source | Notes |
|---|---|
| MQTT | Plain topics, with a field picked from a JSON message if you want one. The setup page lists the topics it hears. |
| Sparkplug B | Metrics of Sparkplug B messages on an MQTT server. |
| OPC UA | The setup page browses the server so you can pick nodes. |
| Modbus TCP | Holding and input registers, coils and discrete inputs. |
| S7 | Data blocks, inputs, outputs and memory. Optimised blocks cannot be read. |
| HTTP/JSON | An address asked again at an interval. The answer can be JSON, a number or text, and a tag can pick a field of it. |
| CSV file | The last row of a file, or the row a key column names. A name pattern follows the newest file. |
| PostgreSQL | One table or view per source. Each tag is a column of one row, read with a read-only statement. |

## Where the values can go

| Output | What it is |
|---|---|
| Built-in MQTT server | Connect runs its own MQTT server. Every tag has one topic, `onotwin/<tag>`, carrying its last value and the time it was read. Read-only for its clients. |
| HTTP API | The same last values for a program that asks instead of subscribing. `GET` only. On in a setup made on the page, off in a settings file that has no `api` block. |
| Outside MQTT server | Connect connects outward and publishes every tag to a server you name. Off unless you turn it on. |
| Database | Connect writes every value as a row into a table of a PostgreSQL database you name, so the values can be asked for later. It only adds rows. Off unless you turn it on. |
| OnoTwin server | Sends machine states and a heartbeat once a minute to [OnoTwin](https://ono.com.tr), a digital twin for factories, and can take its machine list from there. Needs an OnoTwin subscription. Off unless you turn it on. |

The first four need no account and no subscription.

A message on the built-in MQTT server and an answer of the HTTP API look like this:

```
onotwin/press1.count
{"value": 1234, "at": "2026-12-08T10:15:00.000Z"}

GET http://127.0.0.1:18884/values/press1.count
{"tag": "press1.count", "value": 1234, "at": "2026-12-08T10:15:00.000Z"}

GET http://127.0.0.1:18884/values
{"values": [{"tag": "press1.count", "value": 1234, "at": "2026-12-08T10:15:00.000Z"}]}
```

When a source stops answering, its values are removed from every output. A tag with no value has `"value": null` and `"at": null` over HTTP and no kept message on the MQTT server, so a silent source never looks like a live one.

## Run it

You need [Node.js](https://nodejs.org) 20 or later.

```
git clone https://github.com/ONO-Technology/onotwin-connect.git
cd onotwin-connect
npm install
node collector.mjs
```

Then open `http://127.0.0.1:18880` in a browser on the same computer. The setup page is where you add sources, pick tags and turn outputs on. It is in English and Turkish. If another program holds that port, the page opens on the next free one. The address is printed at the start, and `open/setup-page.html` beside the settings file always leads to it.

| Command | What it does |
|---|---|
| `node collector.mjs [config.json]` | Runs with the settings file beside the program, or the one you name. |
| `node collector.mjs [config.json] --check` | Checks the settings file and connects to nothing. |
| `node collector.mjs [config.json] --no-ui` | Runs without the setup page. |

The settings are one JSON file. `config.example.json` shows its shape. Addresses, passwords and keys are kept in that file and in the backup copy made beside it when you save. Passwords and keys are never sent to the setup page.

## Ports and safety

| What | Default address |
|---|---|
| Setup page | `127.0.0.1:18880` |
| Built-in MQTT server | `127.0.0.1:18883` |
| HTTP API | `127.0.0.1:18884` |

When another program holds one of these ports, the rest goes on. The setup page moves to the next free port. An output stays closed, the page says which one and why, and Connect tries it again every ten seconds.

Everything listens on the computer itself by default. To let other computers on the network read the values, you change the host of an output in its settings. Connect then asks for a password on the MQTT server and a key on the HTTP API. Neither of those two connections is encrypted, so open them only on a network you trust. The setup page is never opened to the network.

The key of the HTTP API goes in a header, `Authorization: Bearer <key>` or `X-API-Key: <key>`.

## What is not in this repository

OnoTwin Connect also has readers for one kind of MES and one energy monitoring system. They are part of installations that ONO sets up for its customers and are not public. In this repository `src/mesSoap.mjs`, `src/energyRest.mjs` and `src/energyAlarms.mjs` are stand-ins that say so when a settings file asks for those source types. The code around them is here, because the OnoTwin server output uses it too: `src/plant.mjs`, `src/appConfig.mjs` and `src/appTags.mjs`.

The scripts that build the Windows installer are not here either.

## Tests

```
npm test
npm run test:local
```

`npm test` checks the rules: the settings check, the messages, the page. `npm run test:local` opens real servers on the computer: the built-in MQTT server, an MQTT source, a simulated OPC UA server and a Modbus TCP server. Some of its tests need more and are skipped, and say so, when it is missing: Python with `python-snap7` for S7 (`S7_SIM_PYTHON` names which Python), `openssl` for encrypted connections, and a PostgreSQL installation named in `PG_BIN` for the database source.

## Licence

Apache License 2.0. See `LICENSE` and `NOTICE`.

The source code is developed by ONO and published here at each release. Reports of problems are welcome as issues.
