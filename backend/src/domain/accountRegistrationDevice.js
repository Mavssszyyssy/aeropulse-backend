const REGISTRATION_PLATFORMS = [
  "android_app", "ios_app", "mobile_web", "tablet_web", "desktop_web", "web", "staff_created",
];

const BROWSER_PATTERNS = [
  ["edge", /\b(?:Edg|EdgA|EdgiOS|Edge)\//i],
  ["opera", /\b(?:OPR|OPiOS|Opera)\//i],
  ["samsung_internet", /\bSamsungBrowser\//i],
  ["firefox", /\b(?:Firefox|FxiOS)\//i],
  ["chrome", /\b(?:Chrome|CriOS|Chromium)\//i],
  ["safari", /\bVersion\/[\d.]+.*\bSafari\//i],
];
const REGISTRATION_BROWSERS = BROWSER_PATTERNS.map(([browser]) => browser);

function accountRegistrationDevice(appPlatform, headers = {}) {
  if (appPlatform === "android") return { platform: "android_app" };
  if (appPlatform === "ios") return { platform: "ios_app" };

  const userAgent = typeof headers["user-agent"] === "string" ? headers["user-agent"].slice(0, 1024) : "";
  const browser = BROWSER_PATTERNS.find(([, pattern]) => pattern.test(userAgent))?.[0];
  const mobileHint = headers["sec-ch-ua-mobile"];
  const platformHint = headers["sec-ch-ua-platform"];

  if (!browser && mobileHint !== "?0" && mobileHint !== "?1" && !/\b(?:AppleWebKit|Gecko|Trident)\//i.test(userAgent)) {
    if (/\b(?:okhttp|Dalvik)\//i.test(userAgent)) return { platform: "android_app" };
    if (/\bCFNetwork\//i.test(userAgent)) return { platform: "ios_app" };
    return undefined;
  }

  let platform = "web";
  if (/\b(?:iPad|Tablet)\b/i.test(userAgent) ||
      (mobileHint === "?0" && platformHint === '"Android"') ||
      (/\bAndroid\b/i.test(userAgent) && !/\bMobile\b/i.test(userAgent) && mobileHint !== "?1")) {
    platform = "tablet_web";
  } else if (mobileHint === "?1" || /\b(?:Mobile|iPhone|iPod|Windows Phone)\b/i.test(userAgent)) {
    platform = "mobile_web";
  } else if (mobileHint === "?0" || /\b(?:Windows NT|Macintosh|X11|CrOS|Linux x86_64)\b/i.test(userAgent)) {
    platform = "desktop_web";
  }

  return browser ? { platform, browser } : { platform };
}

module.exports = { REGISTRATION_PLATFORMS, REGISTRATION_BROWSERS, accountRegistrationDevice };
