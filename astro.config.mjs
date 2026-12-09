// @ts-check
import { defineConfig } from 'astro/config';
import { satteri } from '@astrojs/markdown-satteri';
import sitemap from '@astrojs/sitemap';
import icon from 'astro-icon';
// 代码高亮主题：github-light / github-dark 的孪生版，注释是绿的
// （为什么不直接在 CSS 里改，见 shiki-themes.mjs 顶部说明）
import { light as codeThemeLight, dark as codeThemeDark } from './shiki-themes.mjs';
import markdownPostImages from './scripts/markdown-post-images.mjs';

// ============================================================
//  【唯一需要改的地方】把下面换成你自己的域名
//  格式必须带 https:// 并且结尾不要加斜杠
//  例：'https://blog.example.com'  或  'https://example.com'
//  本地开发时可以先不改，上线前务必改掉，否则 RSS / sitemap 会出错
// ============================================================
// 注意：必须用 www.melodyxz.top，不能用裸域 melodyxz.top。
// 裸域是 CNAME 到 EdgeOne，而 Cloudflare 会对裸域做 CNAME 拉平，
// 拉平时它用自己的海外解析器取目标 IP，会拿到 EdgeOne 的海外（新加坡）节点，
// 导致所有访客都被调度到海外、国内速度暴跌。裸域现已 301 跳转到 www。
const SITE_URL = 'https://www.melodyxz.top';

export default defineConfig({
  site: SITE_URL,

  // 生成 /posts/hello/ 这样的目录式 URL（对 CDN 和 SEO 都友好）
  trailingSlash: 'always',
  build: { format: 'directory' },

  integrations: [
    sitemap(),
    // 图标：写 <Icon name="ri:github-line" /> 即可，图标数据在本地 npm 包里，
    // 构建时不联网，只会把真正用到的那几个图标打进产物。
    icon(),
  ],

  // 旧相册页已并入 /album/（2026-12 照片墙重做）：
  // 老书签、老外链（含 ?id=xxx 那种）一律 302 到新的照片海。
  redirects: {
    '/photo-wall': '/album/',
  },

  markdown: {
    processor: satteri({ hastPlugins: [markdownPostImages] }),
    // 代码高亮：一套浅色 + 一套深色，自动跟随主题切换
    // themes 传的是 shiki-themes.mjs 里的主题对象（shiki 自带的 github 主题改了个注释色）
    shikiConfig: {
      themes: { light: codeThemeLight, dark: codeThemeDark },
      defaultColor: false,
      wrap: true,
    },
  },
});
