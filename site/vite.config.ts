// The public marketing site (breezeestimating.ai). Plain static pages that share the web app's design system:
// src/styles/global.css + theme.css are imported as-is, so colors, fonts, cards, buttons and badges match the app.
//
//   npm run site:dev     http://localhost:5174
//   npm run site:build   static files in dist-site/
//
// Each page is an index.html in its own folder, so URLs stay the same as the old site (/features/, /pricing/ ...).
// Placeholders the build fills in on every page:
//   <!--#head-->     shared meta tags, fonts and the theme script
//   <!--#header-->   the top navigation (the current page is marked)
//   <!--#footer-->   the footer
//   <!--#plans-->    the plan cards, built from PLANS in src/api/calc.ts so prices always match sign-up
//   {{i:Name}}       a lucide icon, the same icon set the app uses
import { defineConfig, type Plugin } from 'vite';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as icons from 'lucide-react';
import { buildSync } from 'esbuild';

const root = fileURLToPath(new URL('.', import.meta.url));

// Plans and the trial length come from the app's own pricing rules, so the site can never quote a different price.
// calc.ts uses the app's '@/' alias, so it is bundled on its own first.
type Plan = { name: string; price: number; tagline: string; features: string[] };
const calc = buildSync({
  entryPoints: [resolve(root, '../src/api/calc.ts')], bundle: true, write: false, format: 'cjs', platform: 'node',
  alias: { '@': resolve(root, '../src') }, logLevel: 'silent',
}).outputFiles[0].text;
const calcModule: { exports: { PLANS?: Record<string, Plan>; TRIAL_DAYS?: number } } = { exports: {} };
new Function('module', 'exports', calc)(calcModule, calcModule.exports);
const PLANS = calcModule.exports.PLANS!;
const TRIAL_DAYS = calcModule.exports.TRIAL_DAYS!;
const APP = 'https://app.breezeestimating.ai';

function pages(dir = root): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return ['public', 'partials', 'src', 'node_modules'].includes(f) ? [] : pages(p);
    return f === 'index.html' ? [p] : [];
  });
}

export function icon(name: string, size = 20) {
  const C = (icons as unknown as Record<string, icons.LucideIcon>)[name];
  if (!C) throw new Error(`Unknown icon ${name}`);
  return renderToStaticMarkup(createElement(C, { size, strokeWidth: 1.9, 'aria-hidden': true }));
}

const money = (n: number) => '$' + n.toLocaleString('en-US');

function plansHtml() {
  const keys = Object.keys(PLANS);
  return keys.map((k, i) => {
    const p = PLANS[k];
    const popular = i === 1;
    return `<article class="s-plan card${popular ? ' is-popular' : ''}">
  ${popular ? '<span class="plan-flag">Most popular</span>' : ''}
  <h3 class="plan-name">${p.name}</h3>
  <p class="plan-tag">${p.tagline}</p>
  <div class="plan-price"><span class="num">${money(p.price)}</span><span class="per">per user / month</span></div>
  <p class="plan-annual mono">${money(p.price * 12)} per user, billed yearly</p>
  <ul class="ticks">${p.features.map((f) => `<li>${icon('Check', 16)}<span>${f}</span></li>`).join('')}</ul>
  <a class="btn ${popular ? 'btn-primary' : 'btn-secondary'} btn-lg btn-block" href="${APP}/signup?plan=${k}">Start ${TRIAL_DAYS}-day trial</a>
</article>`;
  }).join('\n');
}

// Social sharing tags and search-engine structured data (og:title/description/url, twitter:card, JSON-LD) used to be
// baked in here. Removed: Yoast SEO now owns all of that on the live site, and having both print at once was
// duplicating every tag. See site/partials/head.html (og:site_name/type/image) and functions.php's title-tag support.

const NAV: [string, string][] = [
  ['/features/', 'Features'], ['/how-it-works/', 'How it works'], ['/pricing/', 'Pricing'],
  ['/mobile-app/', 'Mobile app'], ['/resources/', 'Resources'], ['/about/', 'About'], ['/contact/', 'Contact'],
];

function partials(): Plugin {
  const read = (n: string) => readFileSync(join(root, 'partials', n), 'utf8');
  return {
    name: 'breeze-site-partials',
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        const path = '/' + relative(root, ctx.filename).replace(/\\/g, '/').replace(/index\.html$/, '');
        const nav = NAV.map(([href, label]) => `<a href="${href}"${path === href ? ' aria-current="page"' : ''}>${label}</a>`).join('');
        return html
          .replace('<!--#head-->', read('head.html'))
          .replace('<!--#header-->', read('header.html').replace('{{nav}}', nav))
          .replace('<!--#footer-->', read('footer.html').replace('{{year}}', String(new Date().getFullYear())))
          .replace('<!--#plans-->', plansHtml())
          .replaceAll('{{app}}', APP)
          .replaceAll('{{trialDays}}', String(TRIAL_DAYS))
          .replace(/\{\{i:([A-Za-z0-9]+)(?::(\d+))?\}\}/g, (_, n: string, s?: string) => icon(n, s ? Number(s) : 20));
      },
    },
  };
}

// `npm run site:build:preview` makes a copy that works from any folder (relative links, /about/ -> about/index.html),
// for sharing a preview before the domain points at the new site.
const PORTABLE = process.env.SITE_PORTABLE === '1';

function portable(): Plugin {
  return {
    name: 'breeze-site-portable',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const depth = relative(root, ctx.filename).split(/[\\/]/).length - 1;
        const up = depth ? '../'.repeat(depth) : './';
        return html.replace(/(href|src|content)="\/(?!\/)([^"#]*?)(#[^"]*)?"/g, (_, attr: string, path: string, hash = '') => {
          if (attr === 'content' && !/refresh/.test(_)) return _;
          const target = path === '' || path.endsWith('/') ? path + 'index.html' : path;
          return `${attr}="${up}${target}${hash}"`;
        }).replace(/url=\/([^"]*?)(#[^"]*)?"/g, (_, path: string, hash = '') => `url=${up}${path.endsWith('/') || path === '' ? path + 'index.html' : path}${hash}"`);
      },
    },
  };
}

export default defineConfig({
  root,
  base: PORTABLE ? './' : '/',
  publicDir: resolve(root, 'public'),
  plugins: [partials(), ...(PORTABLE ? [portable()] : [])],
  server: { port: 5174 },
  preview: { port: 4174 },
  build: {
    outDir: resolve(root, PORTABLE ? '../dist-site-preview' : '../dist-site'),
    emptyOutDir: true,
    rollupOptions: { input: Object.fromEntries(pages().map((p) => [relative(root, p).replace(/\/?index\.html$/, '') || 'home', p])) },
  },
});
