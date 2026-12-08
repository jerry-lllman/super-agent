// 终端日志格式化工具：把工具参数/结果压成单行，并按需着色。
const useColor = !!process.stdout.isTTY && !process.env.NO_COLOR;

const wrap = (code: string) => (s: string) =>
  useColor ? `\x1b[${code}m${s}\x1b[0m` : s;

export const gray = wrap("90");
export const cyan = wrap("36");
export const green = wrap("32");
export const red = wrap("31");
export const yellow = wrap("33");

function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, " ↵ ").replace(/[ \t]+/g, " ").trim();
}

export function truncate(s: string, max: number): string {
  const t = oneLine(s);
  return t.length > max ? `${t.slice(0, max)}…(共 ${s.length} 字)` : t;
}

// 对象参数格式化为 key=值，超长值截断。
export function fmtInput(input: unknown, max = 80): string {
  if (input === null || typeof input !== "object") return truncate(String(input ?? ""), max);
  return Object.entries(input as Record<string, unknown>)
    .map(([k, v]) => `${k}=${truncate(typeof v === "string" ? v : JSON.stringify(v), max)}`)
    .join(" ");
}

export function fmtResult(text: string, max = 160): string {
  return truncate(text, max);
}

export function isFailure(text: string): boolean {
  return /不存在|失败|error|错误/i.test(text.slice(0, 80));
}
