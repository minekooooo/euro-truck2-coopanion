/**
 * ETS2 / ATS telemetry dependency installer.
 *
 * Ships one merged plugin (SCS SDK 1.16 + bus_job + truck.world.placement):
 *
 *   <game root>\bin\win_x64\plugins\scs_direct_telemetry.dll
 *
 * The legacy RenCloud scs-telemetry.dll is no longer required; if it is still
 * present the installer renames it so SCS stops loading a second telemetry
 * plugin.
 */
import { copyFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface GameRootInfo {
  gameRoot: string;
  valid: boolean;
  error: string | null;
  exePath: string;
  pluginsDir: string;
  dllPath: string;
  dllInstalled: boolean;
  dllBytes: number;
}

export interface TelemetryInstallResult {
  ok: true;
  release: string;
  asset: string;
  dllPath: string;
  bytes: number;
  backup: string | null;
  message: string;
}

function stripQuotes(value: string): string {
  const s = value.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Accepts the game root, or a path inside it such as ...\bin\win_x64.
 * Always returns a normalized absolute path.
 */
export function inspectGameRoot(raw: string): GameRootInfo {
  const input = stripQuotes(raw || '');
  if (!input) {
    return {
      gameRoot: '',
      valid: false,
      error: '还没有选择游戏根目录',
      exePath: '',
      pluginsDir: '',
      dllPath: '',
      dllInstalled: false,
      dllBytes: 0,
    };
  }
  let root = resolve(input);
  const exeNames = ['eurotrucks2.exe', 'amtrucks.exe'];
  const findExe = (base: string): string | null => {
    for (const name of exeNames) {
      const path = join(base, 'bin', 'win_x64', name);
      if (existsSync(path) && statSync(path).isFile()) return path;
    }
    return null;
  };
  // Allow selecting bin\win_x64 or its parent by mistake; normalize upward.
  let exePath = findExe(root);
  if (!exePath && basename(root).toLowerCase() === 'win_x64') {
    const parent = dirname(dirname(root));
    if (findExe(parent)) {
      root = parent;
      exePath = findExe(root);
    }
  }
  const pluginsDir = join(root, 'bin', 'win_x64', 'plugins');
  const dllPath = join(pluginsDir, 'scs_direct_telemetry.dll');
  const valid = exePath !== null;
  let dllBytes = 0;
  if (existsSync(dllPath)) {
    try {
      dllBytes = statSync(dllPath).size;
    } catch {
      dllBytes = 0;
    }
  }
  return {
    gameRoot: root,
    valid,
    error: valid
      ? null
      : '这个目录不是 ETS2 / ATS 游戏根目录：找不到 bin\\win_x64\\eurotrucks2.exe 或 amtrucks.exe',
    exePath: exePath ?? '',
    pluginsDir,
    dllPath,
    dllInstalled: dllBytes > 0,
    dllBytes,
  };
}

function bundledPluginPath(): string {
  return fileURLToPath(new URL('../assets/plugins/scs_direct_telemetry.dll', import.meta.url));
}

function stamp(): string {
  const d = new Date();
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** Copy the bundled merged plugin into the game and disable the legacy DLL. */
export async function installScsTelemetry(gameRoot: string): Promise<TelemetryInstallResult> {
  const info = inspectGameRoot(gameRoot);
  if (!info.valid) throw new Error(info.error ?? '无效的游戏根目录');
  const source = bundledPluginPath();
  if (!existsSync(source)) {
    throw new Error('安装包内缺少合并版遥测插件：assets/plugins/scs_direct_telemetry.dll');
  }
  mkdirSync(info.pluginsDir, { recursive: true });
  let backup: string | null = null;
  if (existsSync(info.dllPath)) {
    backup = `${info.dllPath}.bak-${stamp()}`;
    copyFileSync(info.dllPath, backup);
  }
  copyFileSync(source, info.dllPath);
  const bytes = statSync(info.dllPath).size;

  // The merged plugin already provides truck.world.placement, so a leftover
  // RenCloud DLL would only add a second writer on the same channels.
  const legacy = join(info.pluginsDir, 'scs-telemetry.dll');
  let legacyMoved: string | null = null;
  if (existsSync(legacy)) {
    const target = `${legacy}.legacy-${stamp()}`;
    try {
      renameSync(legacy, target);
      legacyMoved = target;
    } catch {
      legacyMoved = null;
    }
  }

  const extra = legacyMoved ? `；旧 scs-telemetry.dll 已改名为 ${basename(legacyMoved)}` : '';
  return {
    ok: true,
    release: 'scs_direct_telemetry（合并 SCS SDK 1.16 / bus_job / world.placement）',
    asset: basename(source),
    dllPath: info.dllPath,
    bytes,
    backup,
    message: `已安装合并版遥测插件到 ${info.dllPath}（${Math.round(bytes / 1024)} KB）${extra}。重启游戏后生效。`,
  };
}
