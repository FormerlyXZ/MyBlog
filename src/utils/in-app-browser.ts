/**
 * 识别会拦截或破坏文件下载的 App 内置浏览器（WebView）。
 *
 * 微信、企业微信、QQ 聊天内置、微博、抖音、支付宝、钉钉、小红书、B 站、百度 App 等
 * 内置 WebView 普遍禁止或静默吞掉 blob: / <a download> 下载（安卓常直接拦截，
 * iOS 常改为在线预览而无法保存）。需要区分「QQ 聊天内置浏览器（带 QQ/ 或 QBWebViewType）」
 * 与「独立 QQ 浏览器（仅 MQQBrowser）」，后者可正常下载。
 */
export type ClientOS = 'ios' | 'android' | 'desktop';

export interface InAppBrowserInfo {
  /** 是否处于限制文件下载的 App 内置浏览器 */
  blocked: boolean;
  /** 识别到的 App 名称（普通浏览器为空字符串） */
  name: string;
  /** 设备系统，用于给出对应的「在浏览器打开」引导文案 */
  os: ClientOS;
}

const RULES: ReadonlyArray<{ pattern: RegExp; name: string }> = [
  { pattern: /\bwxwork\b/i, name: '企业微信' },
  { pattern: /\bmicromessenger\b/i, name: '微信' },
  { pattern: /\bqzone\//i, name: 'QQ 空间' },
  { pattern: /\bqq\/|\bqbwebviewtype\b/i, name: 'QQ' },
  { pattern: /\bweibo\b/i, name: '微博' },
  { pattern: /\baweme\b|bytedancewebview|toutiaomicroapp/i, name: '抖音' },
  { pattern: /\balipayclient\b/i, name: '支付宝' },
  { pattern: /\bdingtalk\b/i, name: '钉钉' },
  { pattern: /xiaohongshu|\bxhs(?:lite|app)?\b|\bredbook\b/i, name: '小红书' },
  { pattern: /\bbiliapp\b/i, name: '哔哩哔哩' },
  { pattern: /\bbaiduboxapp\b/i, name: '百度 App' },
  { pattern: /\blark\//i, name: '飞书' },
];

export function detectOS(
  ua = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  platform = typeof navigator !== 'undefined' ? navigator.platform : '',
  maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0,
): ClientOS {
  if (/iphone|ipad|ipod/i.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1)) {
    return 'ios';
  }
  if (/android/i.test(ua)) return 'android';
  return 'desktop';
}

export function detectInAppBrowser(
  ua = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  platform = typeof navigator !== 'undefined' ? navigator.platform : '',
  maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0,
): InAppBrowserInfo {
  const os = detectOS(ua, platform, maxTouchPoints);
  for (const rule of RULES) {
    if (rule.pattern.test(ua)) {
      return { blocked: true, name: rule.name, os };
    }
  }
  return { blocked: false, name: '', os };
}
