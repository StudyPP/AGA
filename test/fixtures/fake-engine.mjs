#!/usr/bin/env node
// 假引擎：读完标准输入后，按环境变量 FAKE_LINES（JSON 数组）逐行输出。
// 每行里的 __STDIN__ / __ARGV__ 会替换成收到的标准输入和参数（JSON 转义后），__ENV{名字}__ 换成这个环境变量（没有时是 <unset>）。
// FAKE_HOLD=1 时输出完不退出，用来测试“停止”；FAKE_EXIT 指定退出码；FAKE_STDERR 写到标准错误。
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const esc = (s) => JSON.stringify(s).slice(1, -1);
  const lines = JSON.parse(process.env.FAKE_LINES || '[]');
  for (const l of lines) {
    const line = l.replaceAll('__STDIN__', esc(input)).replaceAll('__ARGV__', esc(JSON.stringify(process.argv.slice(2))))
      .replace(/__ENV\{(\w+)\}__/g, (_m, k) => esc(process.env[k] ?? '<unset>'));
    process.stdout.write(`${line}\n`);
  }
  if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR);
  if (process.env.FAKE_HOLD) setInterval(() => {}, 1000);
  else process.exitCode = Number(process.env.FAKE_EXIT || 0);
});
