const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const rootDir = path.resolve(__dirname, '..');
const sourcePath = path.join(rootDir, 'native', 'macos-notch-helper', 'main.swift');
const outputDir = path.join(rootDir, 'build', 'macos');
const outputPath = path.join(outputDir, 'notch-helper');
const strict = process.argv.includes('--strict');

if (process.platform !== 'darwin') {
  console.log('[mac-helper] 非 macOS 平台，跳过 notch-helper 编译');
  process.exit(0);
}

if (!fs.existsSync(sourcePath)) {
  const message = `[mac-helper] 找不到源文件：${sourcePath}`;
  if (strict) {
    console.error(message);
    process.exit(1);
  }
  console.warn(message);
  process.exit(0);
}

fs.mkdirSync(outputDir, { recursive: true });

const cleanup = (files) => {
  for (const file of files) {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }
};

// 先清理旧产物，防止后续编译失败时误把过期的二进制打进安装包
cleanup([outputPath]);

const compileTarget = (arch, outFile) => {
  execFileSync('xcrun', [
    'swiftc',
    '-O',
    '-target', `${arch}-apple-macosx12.0`,
    '-framework', 'AppKit',
    '-framework', 'Foundation',
    sourcePath,
    '-o', outFile,
  ], { stdio: 'inherit' });
};

const arm64Path = path.join(outputDir, 'notch-helper-arm64');
const x64Path = path.join(outputDir, 'notch-helper-x86_64');
const hostArch = process.arch === 'arm64' ? 'arm64' : 'x86_64';

try {
  // 优先构建 arm64 + x86_64 通用二进制，保证 macOS 双架构安装包共用同一份 helper
  let builtUniversal = false;
  try {
    compileTarget('arm64', arm64Path);
    compileTarget('x86_64', x64Path);
    execFileSync('lipo', ['-create', arm64Path, x64Path, '-output', outputPath], { stdio: 'inherit' });
    builtUniversal = true;
  } catch (universalError) {
    cleanup([arm64Path, x64Path]);
    if (strict) throw universalError;
    console.warn(`[mac-helper] 通用二进制编译未完成，退回本机架构 ${hostArch}：${universalError.message}`);
    compileTarget(hostArch, outputPath);
  } finally {
    cleanup([arm64Path, x64Path]);
  }
  // lipo 合并会破坏单架构切片自带的 linker 签名，Apple Silicon 上无 ad-hoc 签名会被 SIGKILL
  execFileSync('codesign', ['--force', '--sign', '-', outputPath], { stdio: 'inherit' });
  fs.chmodSync(outputPath, 0o755);
  console.log(`[mac-helper] 编译并签名完成（${builtUniversal ? 'universal: arm64 + x86_64' : hostArch}）：${outputPath}`);
} catch (error) {
  cleanup([outputPath, arm64Path, x64Path]);
  console.error(`[mac-helper] 编译失败：${error.message}`);
  if (strict) process.exit(1);
  console.warn('[mac-helper] 已跳过原生辅助程序，运行时将退回 Electron 启发式刘海定位');
}
