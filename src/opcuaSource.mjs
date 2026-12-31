// An OPC UA source: connects to a server, subscribes each tag's node and hands every Good value
// on. It only reads: it never writes a node or calls a method.
//
// OPC UA tells a value only when it changes, so "no message" does not mean "no connection". The
// source therefore says when its values stop being current (onDrop): the connection is lost, the
// session or the subscription ends, or the subscription goes quiet past its keep-alive. After any
// of those every node is read once, so an unchanged value comes back too.
import { L } from './lang.mjs'
import { join } from 'node:path'
import {
  OPCUAClient, AttributeIds, TimestampsToReturn, MessageSecurityMode, SecurityPolicy,
  UserTokenType, DataType, VariantArrayType,
} from 'node-opcua-client'
import { OPCUACertificateManager } from 'node-opcua-certificate-manager'
import { pickField } from './pick.mjs'
import { plainValue } from './opcuaValue.mjs'

const RETRY_MS = 5000
// A refused sign-in is not retried every few seconds: repeated attempts can lock the account.
const DENIED_RETRY_MS = 5 * 60000
const DENIED_RE = /BadUserAccessDenied|BadIdentityToken|BadUserSignatureInvalid/
const QUIET_MIN_MS = 30000
const KEEPALIVE_COUNT = 10

export function startOpcuaSource({
  source, tags, onReading, onDrop = () => {}, onState = () => {}, log = () => {}, say = () => {}, dataDir,
  retryMs = RETRY_MS, deniedRetryMs = DENIED_RETRY_MS, quietMinMs = QUIET_MIN_MS,
}) {
  const samplingMs = source.samplingMs ?? 1000
  let quietMs = quietMinMs
  const ids = tags.map(t => t.id)
  const said = new Map()          // tag id or '' (the source) → last problem, each said once
  let stopping = false, client = null, session = null, subscription = null, certificates = null
  let lastActivity = 0, watchdog = null, generation = 0, retryTimer = null

  function note(key, problem) {
    if (!key && problem) onState({ connected: false, error: problem })
    if (said.get(key) === problem) return
    if (problem) { said.set(key, problem); log(key ? `TAG:${key}` : `SRC:${source.id}`, problem) }
    else if (said.delete(key) && key) say(`${key}: Yeniden okunuyor`)
  }

  function take(tag, dataValue) {
    lastActivity = Date.now()
    if (!dataValue?.statusCode?.isGood()) {
      // not a reading: the tag leaves the outputs until a Good value comes
      note(tag.id, L(`değer geçerli değil (${dataValue?.statusCode?.name ?? 'durum yok'})`, `value is not good (${dataValue?.statusCode?.name ?? 'durum yok'})`))
      onDrop([tag.id])
      return
    }
    const variant = dataValue.value
    const plain = plainValue(variant?.value, DataType[variant?.dataType], variant?.arrayType !== undefined && variant.arrayType !== VariantArrayType.Scalar)
    const value = pickField(plain, tag.field)
    if (value === undefined) { note(tag.id, L(`"${tag.field}" alanı değerde yok`, `field "${tag.field}" is not in the value`)); return }
    note(tag.id, null)
    onReading(tag.id, value, new Date().toISOString())
  }

  async function readAll(gen) {
    if (!session) return
    let results
    try {
      results = await session.read(tags.map(t => ({ nodeId: t.nodeId, attributeId: AttributeIds.Value })))
    } catch (e) {
      // one node the call cannot take must not fail the rest: read them one by one
      if (gen !== generation || stopping || !session) return
      let failed = 0
      for (const tag of tags) {
        try {
          const dv = await session.read({ nodeId: tag.nodeId, attributeId: AttributeIds.Value })
          if (gen !== generation || stopping) return
          take(tag, dv)
        } catch (one) { failed++; note(tag.id, L(`okunamadı (${tag.nodeId}): ${one.message}`, `could not be read (${tag.nodeId}): ${one.message}`)); onDrop([tag.id]) }
      }
      if (failed === tags.length) throw e   // nothing could be read: the session itself is the problem
      return
    }
    if (gen !== generation || stopping) return
    results.forEach((dv, i) => take(tags[i], dv))
  }

  async function teardown() {
    clearInterval(watchdog); watchdog = null
    const s = subscription, se = session, c = client, m = certificates
    subscription = null; session = null; client = null; certificates = null
    try { await s?.terminate() } catch { /* already gone */ }
    try { await se?.close() } catch { /* already gone */ }
    try { await c?.disconnect() } catch { /* already gone */ }
    try { await m?.dispose() } catch { /* already gone */ }   // it watches its folder until closed
  }

  // Something ended that the library does not repair by itself: start over.
  function restart(gen, why) {
    if (stopping || gen !== generation) return
    generation++
    note('', why)
    onDrop(ids)
    teardown().finally(() => { if (!stopping) retryTimer = setTimeout(run, retryMs) })
  }

  async function run() {
    if (stopping) return
    const gen = ++generation
    try {
      // the collector's own certificate, kept beside config.json
      certificates = new OPCUACertificateManager({ rootFolder: join(dataDir, 'opcua-pki'), automaticallyAcceptUnknownCertificate: true })
      await certificates.initialize()
      if (gen !== generation || stopping) return
      client = OPCUAClient.create({
        applicationName: 'OnoTwin Collector',
        clientCertificateManager: certificates,
        securityMode: MessageSecurityMode[source.securityMode ?? 'None'],
        securityPolicy: SecurityPolicy[source.securityPolicy ?? 'None'],
        // a server often advertises a host name this computer cannot resolve: use the address given
        endpointMustExist: false,
        connectionStrategy: { initialDelay: 1000, maxDelay: 10000, maxRetry: 1e9 },
      })
      client.on('backoff', () => { if (gen === generation) note('', L('sunucuya ulaşılamıyor; yeniden denenecek', 'the server cannot be reached; will retry')) })
      client.on('connection_lost', () => {
        if (gen !== generation || stopping) return
        note('', L('bağlantı koptu; yeniden denenecek', 'connection lost; will retry'))
        onDrop(ids)
      })
      client.on('connection_reestablished', () => {
        if (gen !== generation || stopping) return
        say(L(`${source.id}: Yeniden bağlandı`, `${source.id}: Reconnected`))
        onState({ connected: true, error: null })
        said.delete('')
        // nothing may have changed while away: read every node once
        readAll(gen).catch(e => restart(gen, L(`yeniden bağlandıktan sonra okunamadı: ${e.message}`, `could not read after reconnecting: ${e.message}`)))
      })

      await client.connect(source.url)
      if (gen !== generation || stopping) return
      session = await client.createSession(source.username
        ? { type: UserTokenType.UserName, userName: source.username, password: source.password ?? '' }
        : undefined)
      session.on('session_closed', () => restart(gen, L('oturum kapandı; yeniden kurulacak', 'session closed; will be set up again')))
      session.on('keepalive_failure', () => restart(gen, L('sunucu yanıt vermiyor; yeniden kurulacak', 'the server is not answering; will be set up again')))

      subscription = await session.createSubscription2({
        requestedPublishingInterval: samplingMs,
        requestedMaxKeepAliveCount: KEEPALIVE_COUNT,
        requestedLifetimeCount: KEEPALIVE_COUNT * 6,
        maxNotificationsPerPublish: 0,
        publishingEnabled: true,
        priority: 10,
      })
      // When nothing changes the server sends a keep-alive every (publishing interval × keep-alive
      // count). The server may grant longer ones than asked for, so the quiet window follows what
      // it granted: an idle machine must never look like a dead subscription.
      const granted = (subscription.publishingInterval || samplingMs) * (subscription.maxKeepAliveCount || KEEPALIVE_COUNT)
      quietMs = Math.max(quietMinMs, granted * 3)
      subscription.on('keepalive', () => { lastActivity = Date.now() })
      subscription.on('terminated', () => restart(gen, 'abonelik sona erdi; yeniden kurulacak'))

      for (const tag of tags) {
        try {
          const item = await subscription.monitor(
            { nodeId: tag.nodeId, attributeId: AttributeIds.Value },
            { samplingInterval: samplingMs, discardOldest: true, queueSize: 1 },
            TimestampsToReturn.Neither,
          )
          item.on('changed', dv => { if (gen === generation) take(tag, dv) })
          item.on('err', msg => note(tag.id, `izlenemiyor: ${msg}`))
        } catch (e) {
          note(tag.id, `izlenemiyor (${tag.nodeId}): ${e.message}`)
        }
      }
      if (gen !== generation || stopping) return
      said.delete('')
      say(L(`${source.id}: Bağlandı (${tags.length} düğüm)`, `${source.id}: Connected (nodes: ${tags.length})`))
      onState({ connected: true, error: null })
      // one read of every node: a node the server does not have is named here (its status is
      // not Good), and every tag starts from the value it has now
      await readAll(gen)

      lastActivity = Date.now()
      watchdog = setInterval(() => {
        if (Date.now() - lastActivity > quietMs) restart(gen, 'abonelikten haber gelmiyor; yeniden kurulacak')
      }, Math.min(quietMs / 3, 10000))
    } catch (e) {
      if (gen !== generation || stopping) return
      generation++
      const denied = DENIED_RE.test(e.message)
      note('', denied ? L(`sunucu kullanıcı adını ya da şifreyi kabul etmedi; ${Math.round(deniedRetryMs / 60000)} dakika sonra yeniden denenecek (${e.message.split('\n')[0]})`, `the server did not accept the user name or password; will retry in ${Math.round(deniedRetryMs / 60000)} min (${e.message.split('\n')[0]})`) : e.message.split('\n')[0])
      onDrop(ids)
      await teardown()
      if (!stopping) retryTimer = setTimeout(run, denied ? deniedRetryMs : retryMs)
    }
  }

  run()

  return {
    stop: async () => {
      stopping = true
      generation++
      clearTimeout(retryTimer)   // a retry in five minutes must not keep the process alive
      await teardown()
    },
  }
}
