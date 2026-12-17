// SPDX-License-Identifier: GPL-2.0-or-later
// The pairing flow (WS-E1 B2-B6), in the background: the popup closes as soon
// as the approval tab opens, so everything after the person's click runs
// here, and the popup only renders what is stored (src/shared/connection.ts).
//
// While waiting for approval the toolbar badge is updated on every poll: it
// shows the state, and an extension API call keeps the background alive
// where a fetch alone does not (spike S2).

import {saveAppearance, saveServerAppearance} from "../shared/appearance";
import {consented, deviceNameAllowed} from "../shared/consent";
import {connections, defaultServer, deviceCode, keepCapabilities, mayConnect, saveConnection, setPairing, whileConnectedWith} from "../shared/connection";
import {settings} from "../shared/settings";
import {message} from "../shared/i18n";
import {
  LOCAL_ORIGINS, ServerError, effectiveAddress, isLocal, pollPairing, probe, proveIdentity, readSession, startPairing,
  trustStep, type Failure, type SecureStart, type PairingStart,
} from "../shared/server";
import {connection, token} from "../shared/connection";
import {secretValue, setSecretValue} from "../shared/secrets";
import {
  agree, commitment, identifier, keepTrust, keyMacs, newKeyPair, openReleasedToken, sasNumbers, startContent,
  tokenDigest, trustOrigin, trustRoot, verifyCompletion, verifyKeyMacs, type Agreement, type StartContent,
} from "../shared/trust";

let active = 0;   // the generation of the pairing in progress; a newer one or Cancel ends an older loop

async function badge(text: string): Promise<void> {
  await chrome.action?.setBadgeText?.({text});
}

async function fail(failure: Failure, generation: number): Promise<void> {
  if (generation !== active) return;
  await setPairing({state: "failed", failure});
  await badge("");
}

/** The browser's own name for this connection, for example "Firefox on Linux". */
export async function clientName(): Promise<string> {
  // The browser and system only with the person's optional consent (the disclosure page; in
  // Firefox, its technical-data consent too); else a neutral name, renamed in DownloadPulse.
  if (!(await deviceNameAllowed())) return message("pairingClientGeneric") || "Browser";
  const platform = await chrome.runtime.getPlatformInfo();
  const system = ({mac: "macOS", win: "Windows", linux: "Linux", cros: "ChromeOS", android: "Android",
    openbsd: "OpenBSD", fuchsia: "Fuchsia"} as Record<string, string>)[platform.os] ?? platform.os;
  return message("pairingClientName", [browserName(), system]) || `${browserName()} on ${system}`;
}

function browserName(): string {
  const agent = navigator.userAgent;
  if (/Firefox\//.test(agent)) return "Firefox";
  const brands = (navigator as Navigator & {userAgentData?: {brands?: {brand: string}[]}}).userAgentData?.brands ?? [];
  const named = brands.map((item) => item.brand).find((brand) => !/Chromium|Not.?A.?Brand/i.test(brand));
  return named?.replace(/^Google /, "") || "Chromium";
}

/**
 * B2: look for a DownloadPulse on this computer. One found is offered, not
 * paired: the person chooses it or a different DownloadPulse (operator,
 * 2026-11-18).
 */
export async function connectLocal(): Promise<void> {
  if (!(await consented())) return;
  const generation = ++active;
  await setPairing({state: "probing"});
  // Adding a server (WS-X1): one already connected is not offered again. This computer's
  // DownloadPulse answers at either loopback name, on the same port.
  const connected = Object.keys(await connections()).filter(isLocal).map((origin) => new URL(origin).port);
  for (const origin of LOCAL_ORIGINS) {
    if (connected.includes(new URL(origin).port)) continue;
    if (await probe(origin) === "downloadpulse") {
      if (generation === active) await setPairing({state: "found", server: origin});
      return;
    }
  }
  if (generation === active) await setPairing({state: "not_found"});
}

/** The person chose the DownloadPulse found on this computer. */
export async function pairLocal(origin: string): Promise<void> {
  if (!(LOCAL_ORIGINS as readonly string[]).includes(origin)) return;
  const generation = ++active;
  await setPairing({state: "probing"});
  await pair(origin, generation);
}

/** B3: a server the person named (its origin access already granted by the popup). */
export async function connectRemote(address: string, insecure = false): Promise<void> {
  if (!(await consented())) return;
  const generation = ++active;
  await setPairing({state: "probing"});
  const target = await effectiveAddress(address);
  if (!target) return fail("unreachable", generation);
  // Plain HTTP: never across the internet; on a private network only once the person chose it.
  if (target.transport === "public-http" || (target.transport === "lan-http" && !insecure)) {
    return fail("insecure_refused", generation);
  }
  const found = await probe(target.origin);
  if (found !== "downloadpulse") {
    // A private-network address typed without a scheme was tried over HTTPS only: say how to choose HTTP.
    if (found !== "not_downloadpulse" && !target.schemeGiven && target.privateHost && target.transport === "https") {
      return fail("https_only", generation);
    }
    return fail(found, generation);
  }
  await pair(target.origin, generation, target.transport === "lan-http");
}

export async function cancel(): Promise<void> {
  active += 1;
  const exchange = await secretValue<Exchange>("exchange");
  await setSecretValue("exchange", null);
  await setPairing(null);
  await badge("");
  // DownloadPulse's window stops asking about it.
  if (exchange) {
    try {
      if (exchange.kind === "pairing") await trustStep(exchange.server, "/api/browser/v1/pairings/cancel", {device_code: exchange.deviceCode});
      else {
        const held = await token(exchange.server);
        if (held) await trustStep(exchange.server, "/api/browser/v1/trust/cancel", {}, held);
      }
    } catch {
      // it expires there in any case
    }
  }
}

// ── secure pairing and securing a connection (AC-01, design S; trust.ts) ──

/**
 * The one exchange in progress, kept in IndexedDB (secrets.ts) rather than in this background's
 * memory: the browser may stop the background while its person compares numbers (review S3).
 */
interface Exchange {
  kind: "pairing" | "upgrade";
  server: string;
  deviceCode: string;
  privateKey: CryptoKey;
  publicKey: string;
  content: StartContent;
  acceptDevice: string;
  commitment: string;
  acceptKey?: string;
  secret?: CryptoKey;
  numbers?: number[];
  expiresAt: number;
  interval: number;
}

function agreementOf(exchange: Exchange): Agreement {
  return {secret: exchange.secret!, startDevice: exchange.content.from_device, startKey: exchange.publicKey,
    acceptDevice: exchange.acceptDevice, acceptKey: exchange.acceptKey!, transaction: exchange.content.transaction_id};
}

/**
 * Begin a secure exchange from DownloadPulse's commitment: our key sent, its key checked against
 * that commitment, the shared secret agreed and the numbers shown for comparison.
 */
async function exchangeKeys(exchange: Exchange, generation: number, browserToken?: string): Promise<void> {
  const keyPath = exchange.kind === "pairing" ? "/api/browser/v1/pairings/key" : "/api/browser/v1/trust/key";
  const answer = await trustStep(exchange.server, keyPath,
    exchange.kind === "pairing" ? {device_code: exchange.deviceCode, key: exchange.publicKey} : {key: exchange.publicKey},
    browserToken);
  if (generation !== active) return;
  const acceptKey = answer["key"];
  // DownloadPulse's key must be the one it committed to before it saw ours (Matrix m.sas.v1).
  if (typeof acceptKey !== "string" || (await commitment(acceptKey, exchange.content)) !== exchange.commitment) {
    throw new ServerError("trust_failed");
  }
  let agreement: Agreement;
  try {
    agreement = await agree(exchange.privateKey, exchange.publicKey, acceptKey, exchange.content.from_device,
      exchange.acceptDevice, exchange.content.transaction_id);
  } catch {
    throw new ServerError("trust_failed");
  }
  const numbers = await sasNumbers(agreement);
  const kept: Exchange = {...exchange, acceptKey, secret: agreement.secret, numbers};
  await setSecretValue("exchange", kept);
  await setPairing({state: "comparing", server: exchange.server, numbers, expiresAt: exchange.expiresAt,
    upgrade: exchange.kind === "upgrade"});
  await badge("");
}

/**
 * A secure pairing, begun: ``null`` once it is under way, or -- from an older DownloadPulse that
 * answered without enrolling -- that answer, an ordinary pairing to continue as it is (never a
 * second one started beside it, review G9-R F6).
 */
async function secureStart(origin: string, generation: number): Promise<PairingStart | null> {
  const pair = await newKeyPair();
  const content = startContent(identifier(), identifier());
  const started = await startPairing(origin, await clientName(), content);
  if (!("secure" in started)) return started;
  const secure: SecureStart = started.secure;
  if (secure.transaction_id !== content.transaction_id) throw new ServerError("trust_failed");
  const exchange: Exchange = {kind: "pairing", server: origin, deviceCode: secure.device_code,
    privateKey: pair.privateKey, publicKey: pair.publicKey, content, acceptDevice: secure.from_device,
    commitment: secure.commitment, expiresAt: Date.now() + secure.expires_in * 1000, interval: secure.interval};
  await setSecretValue("exchange", exchange);
  await exchangeKeys(exchange, generation);
  return null;
}

/**
 * Secure an existing connection to DownloadPulse on this computer, in place (its one-time upgrade):
 * the same comparison, no new token; its name, its downloads and its settings are kept.
 */
export async function secureConnection(server: string): Promise<void> {
  const held = await token(server);
  if (!held || !isLocal(server)) return;
  const generation = ++active;
  await setPairing({state: "probing"});
  try {
    const pair = await newKeyPair();
    const content = startContent(identifier(), identifier());
    const started = await trustStep(server, "/api/browser/v1/trust/start", {enroll: content}, held);
    if (generation !== active) return;
    if (started["transaction_id"] !== content.transaction_id || typeof started["from_device"] !== "string"
        || typeof started["commitment"] !== "string") {
      throw new ServerError("trust_failed");
    }
    const exchange: Exchange = {kind: "upgrade", server, deviceCode: "", privateKey: pair.privateKey,
      publicKey: pair.publicKey, content, acceptDevice: started["from_device"], commitment: started["commitment"],
      expiresAt: Date.now() + (Number(started["expires_in"]) || 600) * 1000, interval: 2};
    await setSecretValue("exchange", exchange);
    await exchangeKeys(exchange, generation, held);
  } catch (error) {
    await setSecretValue("exchange", null);
    await fail(error instanceof ServerError ? error.failure : "failed", generation);
  }
}

/**
 * The person said the numbers match: our MAC goes to DownloadPulse, then this waits for its
 * approval in its window. Its answer is believed only once its own MAC over its key verifies,
 * and what it says was established only under its completion MAC -- for securing a connection,
 * naming this connection's own token (review S2).
 */
export async function codesMatch(): Promise<void> {
  const exchange = await secretValue<Exchange>("exchange");
  if (!exchange?.secret || !exchange.numbers) return;
  const generation = ++active;
  const upgrade = exchange.kind === "upgrade";
  await setPairing({state: "confirming", server: exchange.server, numbers: exchange.numbers,
    expiresAt: exchange.expiresAt, upgrade});
  const agreement = agreementOf(exchange);
  const mac = await keyMacs(agreement, true);
  const held = upgrade ? await token(exchange.server) : null;
  const path = upgrade ? "/api/browser/v1/trust/confirm" : "/api/browser/v1/pairings/confirm";
  const body = upgrade ? {mac} : {device_code: exchange.deviceCode, mac};
  let pace = exchange.interval;
  let tick = 0;
  let failures = 0;
  try {
    while (generation === active && Date.now() < exchange.expiresAt) {
      await badge(["·", "··", "···"][tick++ % 3]!);
      let answer: Record<string, unknown>;
      try {
        answer = await trustStep(exchange.server, path, body, held ?? undefined);
        failures = 0;
      } catch (error) {
        if (++failures >= POLL_TRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, pace * 1000));
        continue;
      }
      if (generation !== active) return;
      const status = answer["status"];
      if (status === "approved") {
        await complete(exchange, agreement, answer, held);
        return;
      }
      if (status === "denied" || status === "expired") throw new ServerError(status);
      if (status === "failed") throw new ServerError("trust_failed");
      if (status === "slow_down") pace += 1;
      await new Promise((resolve) => setTimeout(resolve, pace * 1000));
    }
    if (generation === active) throw new ServerError("expired");
  } catch (error) {
    await setSecretValue("exchange", null);
    await fail(error instanceof ServerError ? error.failure : "failed", generation);
  }
}

async function complete(exchange: Exchange, agreement: Agreement, answer: Record<string, unknown>,
                        held: string | null): Promise<void> {
  if (!(await verifyKeyMacs(agreement, answer["mac"], false))) throw new ServerError("trust_failed");
  const root = await trustRoot(agreement);
  const origin = trustOrigin(exchange.server);
  const epoch = answer["epoch"];
  const label = answer["label"];
  const transaction = exchange.content.transaction_id;
  if (typeof epoch !== "string" || typeof label !== "string") throw new ServerError("trust_failed");
  if (exchange.kind === "upgrade") {
    const kept = await connection(exchange.server);
    if (!held || !kept) throw new ServerError("failed");
    // The connection DownloadPulse secured must be this one: its own token ID, under the completion MAC.
    if (!(await verifyCompletion(root, transaction, origin, kept.tokenId, epoch, label, "upgrade", answer["complete"]))) {
      throw new ServerError("trust_failed");
    }
    await keepTrust(exchange.server, {tokenDigest: await tokenDigest(held), tokenId: kept.tokenId, epoch, root});
    await setSecretValue("exchange", null);
    await proveIdentity(exchange.server, held, true);
    await setPairing(null);
    await badge("");
    return;
  }
  const tokenId = answer["token_id"];
  if (typeof tokenId !== "string"
      || !(await verifyCompletion(root, transaction, origin, tokenId, epoch, label, "pairing", answer["complete"]))) {
    throw new ServerError("trust_failed");
  }
  let browserToken: string;
  try {
    browserToken = await openReleasedToken(root, transaction, origin, tokenId, epoch, answer["token"]);
  } catch {
    throw new ServerError("trust_failed");
  }
  // Kept before the token is used at all: from its first request, this connection is a secured one.
  await keepTrust(exchange.server, {tokenDigest: await tokenDigest(browserToken), tokenId, epoch, root});
  await setSecretValue("exchange", null);
  await connected(exchange.server, browserToken, false);
}

async function pair(origin: string, generation: number, plainHttp = false): Promise<void> {
  // At most three servers (WS-X1): a fourth is refused before DownloadPulse is asked to pair
  // (saveConnection refuses it too).
  if (!(await mayConnect(origin))) return fail("too_many", generation);
  try {
    // DownloadPulse on this computer: securely, compared and approved in its own window (AC-01).
    // One that cannot (an older one) pairs as before; that connection is then unsecured, and
    // nothing sensitive is ever sent to it on loopback (server.ts).
    let started: PairingStart | {secure: SecureStart};
    if (isLocal(origin)) {
      const legacy = await secureStart(origin, generation);
      if (legacy === null) return;
      started = legacy;
    } else {
      started = await startPairing(origin, await clientName());
    }
    if ("secure" in started) throw new ServerError("failed");
    if (generation !== active) return;
    const expiresAt = Date.now() + started.expires_in * 1000;
    await setPairing({state: "waiting", server: origin, userCode: started.user_code, expiresAt}, started.device_code);
    // Only a page on this server (startPairing refuses any other, 1.0.8).
    await chrome.tabs.create({url: started.approval_url});
    await waitForApproval(origin, started.interval, expiresAt, generation, plainHttp);
  } catch (error) {
    await fail(error instanceof ServerError ? error.failure : "failed", generation);
  }
}

/** Failed polls in a row that end a pairing (the others are asked again at the polling pace). */
const POLL_TRIES = 3;

async function waitForApproval(origin: string, interval: number, expiresAt: number, generation: number,
                               plainHttp: boolean): Promise<void> {
  let pace = interval;
  let tick = 0;
  let failures = 0;
  while (generation === active && Date.now() < expiresAt) {
    await badge(["·", "··", "···"][tick++ % 3]!);
    await new Promise((resolve) => setTimeout(resolve, pace * 1000));
    if (generation !== active) return;
    const code = await deviceCode();
    if (!code) return fail("expired", generation);
    // One poll that fails -- a dropped connection, a restarting server or proxy -- is not the
    // pairing failing (1.0.3, review 2026-11-22): it is asked again, and only POLL_TRIES failures
    // in a row end it.
    let answer: Awaited<ReturnType<typeof pollPairing>>;
    try {
      answer = await pollPairing(origin, code);
      failures = 0;
    } catch (error) {
      if (++failures >= POLL_TRIES) throw error;
      continue;
    }
    if (answer.status !== "approved") {
      if (answer.status === "denied" || answer.status === "expired") return fail(answer.status, generation);
      if (answer.status === "slow_down") pace += 1;
      continue;
    }
    if (generation !== active) return;
    await connected(origin, answer.token, plainHttp);
    return;
  }
  if (generation === active) await fail("expired", generation);
}

/** A new connection, paired: verified, kept, and its capabilities and appearance read. */
async function connected(origin: string, browserToken: string, plainHttp: boolean): Promise<void> {
  {
    const answer = {token: browserToken};
    const session = await readSession(origin, answer.token);
    // A DownloadPulse that says it proves its identity proves it now, before the connection is kept.
    await proveIdentity(origin, answer.token, true);
    await saveConnection({server: origin, tokenId: session.token.id, label: session.token.label,
      account: session.account.display_name,
      ...(session.account.correspondence ? {correspondence: session.account.correspondence} : {}),
      ...(plainHttp ? {plainHttp: true} : {})}, answer.token);
    await keepCapabilities(origin, answer.token, session);
    // Its own appearance, its identity icon's (EC06): kept with this connection.
    await whileConnectedWith(origin, answer.token, () => saveServerAppearance(origin, session.appearance));
    // The pages and the toolbar are drawn in the default server's colours (WS-X1): another server's never replace them.
    if ((await defaultServer()) === origin) await saveAppearance(session.appearance);
    // Newly connected: browser downloads to DownloadPulse are offered once (popup capture-offer),
    // unless the person already chose either way.
    const chosen = await settings();
    if (!chosen.capture && !chosen.captureAsked) await chrome.storage.local.set({captureOffer: true});
    await setPairing(null);
    await badge("");
  }
}
