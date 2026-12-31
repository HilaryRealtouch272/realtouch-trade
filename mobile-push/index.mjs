import {createHash} from 'node:crypto';
import {DynamoDBClient} from '@aws-sdk/client-dynamodb';
import {DynamoDBDocumentClient, DeleteCommand, PutCommand, QueryCommand} from '@aws-sdk/lib-dynamodb';
import webPush from 'web-push';
import {kinds, matches, signalEvents, timeframes, validSubscription} from './events.mjs';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const {TABLE, SITE, PUBLIC_KEY, PRIVATE_KEY, SCHEDULE_ARN} = process.env;
const origin = new URL(SITE).origin;
const day = 86400000;
const digest = value => createHash('sha256').update(value).digest('hex');
const response = (statusCode, body) => ({
  statusCode,
  headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
  body: JSON.stringify(body)
});

function validPreferences(prefs) {
  return Array.isArray(prefs?.kinds) && prefs.kinds.length > 0 &&
    prefs.kinds.length <= kinds.length && prefs.kinds.every(kind => kinds.includes(kind)) &&
    Array.isArray(prefs.symbols) && prefs.symbols.length <= 50 &&
    prefs.symbols.every(value => typeof value === 'string' && /^[A-Z0-9/._-]{1,24}$/.test(value)) &&
    Array.isArray(prefs.strategies) && prefs.strategies.length <= 20 &&
    prefs.strategies.every(value => typeof value === 'string' && /^[A-Za-z]{1,40}$/.test(value)) &&
    (prefs.timeframes === undefined || (Array.isArray(prefs.timeframes) &&
      prefs.timeframes.length <= timeframes.length && prefs.timeframes.every(value => timeframes.includes(value))));
}

async function api(event) {
  if (event.headers.origin !== origin) return response(403, {error: 'Origin denied'});
  const {method, path} = event.requestContext.http;
  if (method === 'GET' && path === '/config') return response(200, {publicKey: PUBLIC_KEY});
  if (path !== '/subscription' || !['PUT', 'DELETE'].includes(method)) {
    return response(404, {error: 'Route unavailable'});
  }
  if (event.isBase64Encoded || !event.body || event.body.length > 4096) {
    return response(400, {error: 'Invalid request'});
  }
  let input;
  try {
    input = JSON.parse(event.body);
  } catch {
    return response(400, {error: 'Invalid JSON'});
  }
  const subscription = input?.subscription;
  if (!validSubscription(subscription)) return response(400, {error: 'Invalid push subscription'});
  const key = {pk: 'device', sk: digest(subscription.endpoint)};
  const owner = digest(subscription.keys.auth);
  if (method === 'DELETE') {
    await db.send(new DeleteCommand({
      TableName: TABLE, Key: key, ConditionExpression: 'attribute_not_exists(sk) OR #owner = :owner',
      ExpressionAttributeNames: {'#owner': 'owner'},
      ExpressionAttributeValues: {':owner': owner}
    }));
    return response(200, {enabled: false});
  }
  if (!validPreferences(input.prefs)) return response(400, {error: 'Invalid notification preferences'});
  const {kinds, symbols, strategies, timeframes = []} = input.prefs;
  await db.send(new PutCommand({
    TableName: TABLE,
    Item: {...key, subscription: {endpoint: subscription.endpoint, keys: subscription.keys},
      owner, prefs: {kinds, symbols, strategies, timeframes},
      enabledAt: Date.now()},
    ConditionExpression: 'attribute_not_exists(sk) OR #owner = :owner',
    ExpressionAttributeNames: {'#owner': 'owner'},
    ExpressionAttributeValues: {':owner': owner}
  }));
  return response(200, {enabled: true});
}

async function* devices() {
  let start;
  do {
    const page = await db.send(new QueryCommand({
      TableName: TABLE, KeyConditionExpression: 'pk = :device',
      ExpressionAttributeValues: {':device': 'device'}, ExclusiveStartKey: start,
      ConsistentRead: true
    }));
    yield* page.Items;
    start = page.LastEvaluatedKey;
  } while (start);
}

async function loadFeed(name) {
  const result = await fetch(new URL(name, SITE), {signal: AbortSignal.timeout(15000), redirect: 'error'});
  if (!result.ok) throw new Error('Signal feed unavailable: ' + name);
  return result.json();
}

async function deliver(device, event, now) {
  const key = {pk: 'delivery:' + device.sk, sk: digest(event.id)};
  try {
    await db.send(new PutCommand({
      TableName: TABLE, Item: {...key, expires: Math.floor((now + 90 * day) / 1000)},
      ConditionExpression: 'attribute_not_exists(sk)'
    }));
  } catch (error) {
    if (error.name === 'ConditionalCheckFailedException') return;
    throw error;
  }
  try {
    await webPush.sendNotification(device.subscription, JSON.stringify({
      title: event.title, body: event.body, tag: key.sk, details: event.details
    }), {
      TTL: 3600, timeout: 8000,
      vapidDetails: {subject: SITE, publicKey: PUBLIC_KEY, privateKey: PRIVATE_KEY}
    });
  } catch (error) {
    if ([404, 410].includes(error.statusCode)) {
      await db.send(new DeleteCommand({
        TableName: TABLE, Key: {pk: device.pk, sk: device.sk},
        ConditionExpression: 'enabledAt = :enabledAt',
        ExpressionAttributeValues: {':enabledAt': device.enabledAt}
      })).catch(err => {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      });
      return 'gone';
    }
    if (error.statusCode === 429 || error.statusCode >= 500) {
      await db.send(new DeleteCommand({TableName: TABLE, Key: key}));
    }
    console.error('Push provider error', error.statusCode ?? error.code ?? 'unknown');
  }
}

async function dispatch() {
  const [snapshot, ledger] = await Promise.all([loadFeed('signals.json'), loadFeed('signal-log.json')]);
  const now = Date.now();
  const recent = signalEvents(snapshot, ledger).filter(event => event.at >= now - day && event.at <= now);
  if (!recent.length) return {events: 0};
  for await (const device of devices()) {
    for (const event of recent) {
      if (event.at <= device.enabledAt || !matches(event, device.prefs)) continue;
      if (await deliver(device, event, now) === 'gone') break;
    }
  }
  return {events: recent.length};
}

export async function handler(event) {
  if (event.requestContext?.http) {
    try {
      return await api(event);
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return response(409, {error: 'Subscription changed'});
      console.error('Subscription operation failed', error.name);
      return response(503, {error: 'Notifications are temporarily unavailable'});
    }
  }
  if (event.source === 'aws.events' && event.resources?.includes(SCHEDULE_ARN)) return dispatch();
  throw new Error('Unsupported invocation');
}
