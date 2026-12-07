const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseEnvText, credentials, feedBlocked, FEEDS } = require('../node/market.cjs');

/* ---- parseEnvText：引号、export 前缀、行尾注释、无关行 ---- */
const text = [
  '# comment',
  'export ALPACA_API_KEY="PKTESTKEY1234567890AB"',
  "ALPACA_API_SECRET = 'abc123secret'  # trailing note",
  'OTHER_VAR=ignored',
  '',
].join('\n');
let v = parseEnvText(text);
assert.equal(v.ALPACA_API_KEY, 'PKTESTKEY1234567890AB');
assert.equal(v.ALPACA_API_SECRET, 'abc123secret');
assert.equal(Object.keys(v).length, 2, '只取两个 Alpaca 键');
assert.deepEqual(parseEnvText(''), {});

/* ---- credentials：环境变量优先 ---- */
v = credentials({ env: { ALPACA_API_KEY: 'K1', ALPACA_API_SECRET: 'S1' }, homedir: '/nonexistent-home' });
assert.equal(v['APCA-API-KEY-ID'], 'K1');
assert.equal(v['APCA-API-SECRET-KEY'], 'S1');

/* ---- credentials：规范配置文件命中；缺键文件被跳过并记录 ---- */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-cred-'));
fs.mkdirSync(path.join(home, '.config', 'research-desk'), { recursive: true });
fs.mkdirSync(path.join(home, 'Downloads', 'jnk spy', 'spy_jnk_data_ingestion_v1'), { recursive: true });
assert.throws(() => credentials({ env: {}, homedir: home }), /research-desk\/alpaca\.env/, '缺规范文件时报错并指向规范路径');
fs.writeFileSync(path.join(home, 'Downloads', 'jnk spy', 'spy_jnk_data_ingestion_v1', '.env'), 'ALPACA_API_KEY=OLD\nALPACA_API_SECRET=OLDSEC\n');
fs.writeFileSync(path.join(home, '.config', 'research-desk', 'alpaca.env'), 'ALPACA_API_KEY=NEWKEY\nALPACA_API_SECRET=NEWSEC\n');
v = credentials({ env: {}, homedir: home });
assert.equal(v['APCA-API-KEY-ID'], 'NEWKEY', '规范文件优先于旧位置');
fs.unlinkSync(path.join(home, '.config', 'research-desk', 'alpaca.env'));
v = credentials({ env: {}, homedir: home });
assert.equal(v['APCA-API-SECRET-KEY'], 'OLDSEC', '旧下载目录位置向后兼容');
/* 部分环境变量不齐时回退到文件 */
v = credentials({ env: { ALPACA_API_KEY: 'K1' }, homedir: home });
assert.equal(v['APCA-API-KEY-ID'], 'OLD', '环境变量只有一半时改用文件');
/* 全部落空：错误信息列出已探测路径 */
fs.unlinkSync(path.join(home, 'Downloads', 'jnk spy', 'spy_jnk_data_ingestion_v1', '.env'));
try { credentials({ env: {}, homedir: home }); assert.fail('should throw'); }
catch (e) { assert.match(e.message, /已探测/); assert.match(e.message, /~\/\.config\/research-desk\/alpaca\.env/); }
fs.rmSync(home, { recursive: true, force: true });

/* ---- feedBlocked：订阅/401/403 类错误触发 feed 切换，网络类不触发 ---- */
assert.ok(feedBlocked(new Error('Alpaca sip 行情请求失败 HTTP 403')));
assert.ok(feedBlocked(new Error('subscription does not permit querying recent SIP data')));
assert.ok(feedBlocked(new Error('HTTP 401')));
assert.ok(!feedBlocked(new Error('Alpaca 行情请求超时')));
assert.ok(!feedBlocked(new Error('Alpaca 行情连接失败，请检查本机连接后重试')));

/* ---- feed 顺序：sip → delayed_sip → iex，标签如实 ---- */
assert.deepEqual(FEEDS.map(f => f.id), ['sip', 'delayed_sip', 'iex']);
assert.ok(FEEDS.every(f => f.label.includes('Alpaca') && f.note.length > 10));

console.log('credentials.test.cjs: all assertions passed');

process.stdin.destroy();
