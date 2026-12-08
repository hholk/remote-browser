const ORIGIN = "https://connect-ph.beinsports.com";
const CHATGPT_URL = "https://chatgpt.com/";

/** Resolve only supported beIN relative paths or named experiences; never accept arbitrary external URLs. */
export function openTarget(value: string): string | null {
  if (value === "chatgpt") return CHATGPT_URL;
  if (!value.startsWith("/") || value.startsWith("//") || /[\\#\x00-\x1f\x7f]/.test(value)) return null;
  const question = value.indexOf("?");
  const path = question < 0 ? value : value.slice(0, question);
  const query = question < 0 ? "" : value.slice(question);
  if (!/^\/(?:en\/)?(?:events|videos|tv)(?:\/[A-Za-z0-9_-]+)*\/?$/.test(path)) return null;
  if (/%(?![0-9a-fA-F]{2})/.test(query) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(query)) return null;
  return ORIGIN + (path.startsWith("/en/") ? path : `/en${path}`) + query;
}

export const DEFAULT_SITE = `${ORIGIN}/en`;
