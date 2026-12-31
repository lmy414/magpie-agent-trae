#!/usr/bin/env node
import { createBridge, DEFAULT_PORT, LOCAL_TOKEN } from './bridge.mjs';
import { restoreLegacyClientRefresh } from './legacy-client-refresh.mjs';
import { installation } from './installation.mjs';
import { runManualUpdate } from './updater.mjs';
import { resetJournal } from './sync.mjs';
import { detectTraeCli } from './trae-cli.mjs';
import { checkWslAccess } from './wsl.mjs';

const command = process.argv[2] || 'status';
const port = Number(process.env.MAGPIE_TRAE_PORT || DEFAULT_PORT);
const TRUST_LABELS = {
  verified: '已核验版本白名单',
  cached: '本机缓存已核验',
  cryptographically_verified: '账户 ak 解密验证',
  evergreen: '3.4.x 通用通道（待账户 ak 验证）',
  empty_catalog_provisional: '空目录临时通道（写入后回读验证）',
};
if (command === 'setup') {
  const client = installation();
  console.log(`平台 ${client.platform}，客户端版本 ${client.version ?? '未知'}，默认模式 ${client.mode}。`);
  if (client.trust) console.log(`凭据验证通道：${TRUST_LABELS[client.trust] || client.trust}（${client.trust}）。`);
  console.log('在 Magpie 的 Agent 页面打开 Trae 接入，运行 models 查看可选模型 ID。');
  if (client.mode === 'native') console.log('添加或移除模型后，请重新打开模型菜单、切换项目或重启 Trae。自动同步的模型带有“· Magpie”后缀。');
  else {
    const cli = detectTraeCli();
    if (cli) console.log(`检测到 Trae CLI，模型将自动同步到 ${cli.config}。`);
  }
  console.log(`手动接入时，在 Trae 添加 OpenAI Chat Completions 自定义模型，打开完整 URL，填写 http://127.0.0.1:${port}/v1/chat/completions、models 中的模型 ID 和以下本机桥接标记。\n${LOCAL_TOKEN}`);
  console.log('检查或升级到最新 GitHub Release：magpie-trae update（仅检查：magpie-trae update --check）。');
} else if (command === 'restore-client') {
  const result = restoreLegacyClientRefresh();
  console.log(JSON.stringify(result, null, 2));
} else if (command === 'reset-journal') {
  try {
    const result = resetJournal();
    if (result.state === 'archived') {
      console.log(`已将当前同步日志归档到 ${result.archive}，账号 ${result.account} 的回滚记录已保留。重新启用 Trae 接入后会按当前登录账号开始新的同步。`);
    } else console.log('当前没有活动同步日志，已清除卡住的同步状态。');
    if (result.clearedPending?.length) {
      console.log(`已清除 ${result.clearedPending.length} 个卡住的待完成操作记录；模型条目保持不变，下次同步会按目录重新核对。`);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`reset-journal_failed: ${error.message}`);
    process.exitCode = 1;
  }
} else if (command === 'wsl-check') {
  try {
    const report = await checkWslAccess({ port });
    console.log(JSON.stringify({ bridge: report.bridge, wsl: report.wsl, probe: report.probe, diagnosis: report.diagnosis }, null, 2));
    console.log(report.guidance);
    for (const note of report.notes) console.log(note);
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`wsl_check_failed: ${error.message}`);
    process.exitCode = 1;
  }
} else if (command === 'serve') {
  const bridge = createBridge({ port, nativeSync: false });
  await bridge.listen();
  console.log(`Trae bridge listening on 127.0.0.1:${port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await bridge.close(); });
} else if (command === 'update') {
  const args = process.argv.slice(3);
  const unknown = args.filter(arg => arg !== '--check');
  if (unknown.length) {
    console.error('Usage: magpie-trae update [--check]');
    process.exitCode = 1;
  } else {
    const result = await runManualUpdate({ checkOnly: args.includes('--check') });
    console.log(JSON.stringify(result, null, 2));
    if (result.action === 'failed' || result.action === 'error') process.exitCode = 1;
  }
} else if (command === 'status' || command === 'models') {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
    const status = await response.json().catch(() => null);
    if (!response.ok || status?.name !== 'magpie-trae') throw new Error('bridge_port_in_use');
    console.log(JSON.stringify(command === 'models' ? status.models : status, null, 2));
  } catch (error) {
    const address = `127.0.0.1:${port}`;
    if (error.message === 'bridge_port_in_use') console.error(`bridge_port_in_use: ${address} is answering but is not the Trae bridge. Check the configured port.`);
    else if (error.cause?.code === 'ECONNREFUSED') console.error(`bridge_connection_refused: ${address} (Cronet -102). Restart Magpie with the plugin enabled, or run magpie-trae serve while the Magpie gateway is running.`);
    else console.error(`Trae bridge at ${address} is not answering. Keep Magpie running and enable this plugin.`);
    process.exitCode = 1;
  }
} else { console.error('Usage: magpie-trae status|models|setup|update|serve|restore-client|reset-journal|wsl-check'); process.exitCode = 1; }
