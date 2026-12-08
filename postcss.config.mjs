// ============================================================
//  PostCSS 配置
//  说明：Astro 官方已弃用 @astrojs/tailwind 集成，
//  这里直接用 PostCSS 插件接入 Tailwind 3，是官方推荐做法。
//  Astro 会自动读取本文件，不需要在 astro.config.mjs 里注册任何东西。
// ============================================================

import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

// daisyUI 把包装元素和原生 input 的禁用样式合并生成。包装元素有子 input，
// 所以它自己没有 ::placeholder。Blink 会为这种 :has() 伪元素规则无效化
// 整页样式，文章目录更新 class 时就能触发。保留原生 input 的占位符规则。
const wrapperPlaceholder = /^\.(?:\\!)?input:has\(\s*>\s*input\[disabled\]\s*\)::(?:-moz-)?placeholder$/;

const removeWrapperPlaceholder = {
  postcssPlugin: 'remove-daisyui-wrapper-placeholder',
  OnceExit(root) {
    root.walkRules((rule) => {
      if (!rule.selector.includes('input[disabled]')) return;
      const selectors = rule.selectors.filter((selector) => !wrapperPlaceholder.test(selector));
      if (selectors.length === rule.selectors.length) return;
      if (selectors.length) rule.selectors = selectors;
      else rule.remove();
    });
  },
};

export default {
  plugins: [tailwindcss(), autoprefixer(), removeWrapperPlaceholder],
};
