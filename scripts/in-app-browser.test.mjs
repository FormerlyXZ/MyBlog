import assert from 'node:assert/strict';
import test from 'node:test';
import { detectInAppBrowser } from '../src/utils/in-app-browser.ts';

test('识别微信与企业微信内置浏览器并区分系统', () => {
  const iosWeChat = detectInAppBrowser(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.48(0x18003030) NetType/WIFI Language/zh_CN',
  );
  assert.deepEqual(iosWeChat, { blocked: true, name: '微信', os: 'ios' });

  const androidWeChat = detectInAppBrowser(
    'Mozilla/5.0 (Linux; Android 14; 23116PN5BC Build/UKQ1.230804.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.0.0 Mobile Safari/537.36 XWEB/1160065 MMWEBSDK/20231202 MicroMessenger/8.0.47.2560',
  );
  assert.deepEqual(androidWeChat, { blocked: true, name: '微信', os: 'android' });

  const winWeChat = detectInAppBrowser(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36 NetType/WIFI MicroMessenger/7.0.20.1781(0x6700143B) WindowsWechat(0x63090a13)',
  );
  assert.deepEqual(winWeChat, { blocked: true, name: '微信', os: 'desktop' });

  const wecom = detectInAppBrowser(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 wxwork/4.1.20 MicroMessenger/7.0.1',
  );
  assert.deepEqual(wecom, { blocked: true, name: '企业微信', os: 'ios' });
});

test('准确区分 QQ 聊天内置浏览器与独立 QQ 浏览器', () => {
  const androidQQ = detectInAppBrowser(
    'Mozilla/5.0 (Linux; Android 13; wv) AppleWebKit/537.36 Chrome/109.0.0.0 Mobile MQQBrowser/6.2 TBS/046515 Safari/537.36 V1_AND_SQ_8.9.70_4312_YYB_D QQ/8.9.70.11805',
  );
  assert.deepEqual(androidQQ, { blocked: true, name: 'QQ', os: 'android' });

  const iosQQ = detectInAppBrowser(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 QQ/8.9.93.622 V1_IPH_SQ_8.9.93_1_APP_A Pixel/1179 Core/WKWebView QBWebViewType/1',
  );
  assert.deepEqual(iosQQ, { blocked: true, name: 'QQ', os: 'ios' });

  const standaloneQQBrowser = detectInAppBrowser(
    'Mozilla/5.0 (Linux; U; Android 13; zh-cn; 23116PN5BC Build/TKQ1) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.0.0 Mobile MQQBrowser/14.3 Safari/537.36',
  );
  assert.deepEqual(standaloneQQBrowser, { blocked: false, name: '', os: 'android' });
});

test('识别微博、抖音、支付宝、钉钉、小红书、B 站等内置浏览器', () => {
  assert.equal(detectInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) Mobile/15E148 Weibo (iPhone16,1__weibo__14.1.1)').name, '微博');
  assert.equal(detectInAppBrowser('Mozilla/5.0 (Linux; Android 13; wv) AppName/aweme BytedanceWebview/d8a21c6').name, '抖音');
  assert.equal(detectInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AlipayClient/10.5.30 Safari/604.1').name, '支付宝');
  assert.equal(detectInAppBrowser('Mozilla/5.0 (Linux; Android 13; wv) DingTalk/7.5.0').name, '钉钉');
  assert.equal(detectInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) xhs/8.20').name, '小红书');
  assert.equal(detectInAppBrowser('Mozilla/5.0 (Linux; Android 13; wv) BiliApp/76800100').name, '哔哩哔哩');
});

test('常规系统与桌面浏览器不误判拦截', () => {
  const iosSafari = detectInAppBrowser(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  );
  assert.deepEqual(iosSafari, { blocked: false, name: '', os: 'ios' });

  const ipadSafari = detectInAppBrowser(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    'MacIntel',
    5,
  );
  assert.deepEqual(ipadSafari, { blocked: false, name: '', os: 'ios' });

  const androidChrome = detectInAppBrowser(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
  );
  assert.deepEqual(androidChrome, { blocked: false, name: '', os: 'android' });

  const desktopEdge = detectInAppBrowser(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
  );
  assert.deepEqual(desktopEdge, { blocked: false, name: '', os: 'desktop' });
});
