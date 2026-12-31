// Packs the built marketing site (dist-site/) as a WordPress theme in dist-wp/breeze-site/.
//   npm run site:build:wp     (runs site:build first)
//
// The theme serves the same pages as the static site. On activation it creates one WordPress page per site page
// (same slugs, so URLs like /features/ stay the same), sets Home as the front page, and assigns each page its layout.
// Page content lives in the theme's pages/ folder; asset and link paths are filled in at request time, so the theme
// works at the domain root or in a sub-folder.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const src = join(repo, 'dist-site');
const out = join(repo, 'dist-wp', 'breeze-site');
const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version ?? '1.0.0';
rmSync(join(repo, 'dist-wp'), { recursive: true, force: true });
mkdirSync(join(out, 'pages'), { recursive: true });

for (const d of ['assets', 'shots', 'brand']) cpSync(join(src, d), join(out, d), { recursive: true });
cpSync(join(src, 'favicon.svg'), join(out, 'favicon.svg'));
cpSync(join(src, 'favicon.ico'), join(out, 'favicon.ico'));
cpSync(join(src, 'apple-touch-icon.png'), join(out, 'apple-touch-icon.png'));
cpSync(join(repo, 'site/wordpress/screenshot.png'), join(out, 'screenshot.png'));
for (const f of readdirSync(join(out, 'assets')).filter((f) => f.endsWith('.css'))) {
  const p = join(out, 'assets', f);
  writeFileSync(p, readFileSync(p, 'utf8').replace(/url\(\/assets\//g, 'url(./'));
}

const ASSET = /(href|src|content)="(?:https:\/\/breezeestimating\.ai)?\/((?:assets|shots|brand)\/[^"]*|favicon\.svg|favicon\.ico|apple-touch-icon\.png)"/g;
const LINK = /(href|content)="(?:https:\/\/breezeestimating\.ai)?\/([^"/][^"]*|)"/g;
const prep = (html) => html
  .replace(ASSET, (_, a, p) => `${a}="{{theme}}/${p}"`)
  .replace(/<link rel="canonical" href="[^"]*" \/>/, '<link rel="canonical" href="{{canonical}}" />')
  .replace(/property="og:url" content="[^"]*"/, 'property="og:url" content="{{canonical}}"')
  .replace(LINK, (m, a, p) => (a === 'content' ? m : `${a}="{{home}}/${p}"`))
  .replace('data-endpoint=""', 'data-endpoint="{{demo}}"')
  .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, (s) => s
    .replace(/https:\/\/breezeestimating\.ai\/(assets|shots|brand)\//g, '{{theme}}/$1/')
    .replace(/https:\/\/breezeestimating\.ai\//g, '{{home}}/'));

const LABELS = { about: 'About', contact: 'Contact', features: 'Features', 'how-it-works': 'How it works', 'mobile-app': 'Mobile app', pricing: 'Pricing', 'privacy-policy': 'Privacy Policy', 'terms-of-service': 'Terms of Service' };
const pages = [];
for (const dir of readdirSync(src)) {
  const f = join(src, dir, 'index.html');
  if (dir === 'index.html' || !statSync(join(src, dir)).isDirectory()) continue;
  try { statSync(f); } catch { continue; }
  const html = readFileSync(f, 'utf8');
  const to = html.match(/http-equiv="refresh" content="0; url=\/([^"]*)"/);
  if (to) { pages.push({ slug: dir, redirect: to[1] }); continue; }
  writeFileSync(join(out, 'pages', `${dir}.html`), prep(html));
  pages.push({ slug: dir, title: LABELS[dir] ?? html.match(/<h1[^>]*>(.*?)<\/h1>/s)?.[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() });
}
writeFileSync(join(out, 'pages', 'home.html'), prep(readFileSync(join(src, 'index.html'), 'utf8')));

// A not-found page in the same layout, made from the Privacy Policy page.
const nf = readFileSync(join(out, 'pages', 'privacy-policy.html'), 'utf8')
  .replace(/<title>.*?<\/title>/, '<title>Page not found | Breeze.Ai</title>')
  .replace(/<meta name="description"[^>]*>/, '<meta name="robots" content="noindex" />')
  .replace(/<meta property="og:title"[^>]*>/, '<meta property="og:title" content="Page not found | Breeze.Ai" />')
  .replace(/<meta property="og:description"[^>]*>/, '<meta property="og:description" content="The page you\'re looking for doesn\'t exist." />')
  .replace(/<link rel="canonical"[^>]*>/, '')
  .replace(/<main id="main">[\s\S]*<\/main>/, `<main id="main">
      <section class="s-page-hero bp"><span class="ticks-corner tl"></span><div class="s-wrap narrow"><div class="s-hero-copy">
        <span class="eyebrow">404</span><h1 class="s-h1">We couldn't find that page.</h1>
        <p class="s-lead">It may have moved. The links above go to every page on the site.</p>
        <div class="s-cta-row"><a class="btn btn-primary btn-lg" href="{{home}}/">Go to the home page</a></div>
      </div></div></section>
    </main>`);
writeFileSync(join(out, 'pages', '404.html'), nf);

// A single-post page, made from the Privacy Policy page: a real WordPress post's own title and content replace the
// legal text at request time (see breeze_site_render_single() in functions.php); everything else (header, footer,
// nav, assets) stays the same so a blog post looks like the rest of the site.
const sp = readFileSync(join(out, 'pages', 'privacy-policy.html'), 'utf8')
  .replace(/<title>.*?<\/title>/, '')
  .replace(/<main id="main">[\s\S]*<\/main>/, `<main id="main">
      <section class="s-page-hero bp"><span class="ticks-corner tl"></span><div class="s-wrap narrow"><div class="s-hero-copy">
        <span class="eyebrow">Blog</span><h1 class="s-h1">{{post_title}}</h1>
      </div></div></section>
      <section class="s-section"><div class="s-wrap narrow"><article class="legal">{{post_content}}</article></div></section>
    </main>`);
writeFileSync(join(out, 'pages', 'single-post.html'), sp);

const real = pages.filter((p) => !p.redirect);
const redirects = pages.filter((p) => p.redirect);
const php = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

writeFileSync(join(out, 'style.css'), `/*
Theme Name: Breeze Site
Theme URI: https://breezeestimating.ai/
Author: Breeze.Ai
Description: The Breeze.Ai marketing site, in the same design as the Breeze.Ai web app. Activating the theme creates the site's pages (Home, Features, How it works, Pricing, Mobile app, About, Contact, Terms of Service, Privacy Policy) and sets Home as the front page.
Version: ${version}
Requires at least: 6.0
Requires PHP: 7.4
License: Proprietary
Text Domain: breeze-site
*/
/* The site's styles are in assets/. */
`);

writeFileSync(join(out, 'functions.php'), `<?php
/**
 * Breeze Site theme. Generated from the Breeze marketing site source. Change the site there and rebuild, rather than editing here.
 */
if (!defined('ABSPATH')) exit;

add_action('after_setup_theme', function () {
  add_theme_support('post-thumbnails');
  add_theme_support('title-tag');
});

/** slug => page title, for every page the theme serves. */
function breeze_site_pages() {
  return array(
${real.map((p) => `    ${php(p.slug)} => ${php(p.title || p.slug)},`).join('\n')}
  );
}

/** Old addresses that now live on another page. */
function breeze_site_redirects() {
  return array(
${redirects.map((p) => `    ${php(p.slug)} => ${php(p.redirect)},`).join('\n')}
  );
}

/** On activation: create any missing pages, use Home as the front page, and turn on /page-name/ links if they're off. */
function breeze_site_activate() {
  $home = get_page_by_path('home');
  if (!$home) {
    $home_id = wp_insert_post(array('post_type' => 'page', 'post_status' => 'publish', 'post_title' => 'Home', 'post_name' => 'home'));
  } else {
    $home_id = $home->ID;
  }
  foreach (breeze_site_pages() as $slug => $title) {
    $page = get_page_by_path($slug);
    if (!$page) {
      wp_insert_post(array('post_type' => 'page', 'post_status' => 'publish', 'post_title' => wp_strip_all_tags($title), 'post_name' => $slug));
    } elseif ($page->post_status !== 'publish') {
      // WordPress starts every site with a draft Privacy Policy page; publish it so its address works.
      wp_update_post(array('ID' => $page->ID, 'post_status' => 'publish'));
    }
  }
  update_option('show_on_front', 'page');
  update_option('page_on_front', $home_id);
  if (!get_option('permalink_structure')) {
    update_option('permalink_structure', '/%postname%/');
  }
  flush_rewrite_rules();
}
add_action('after_switch_theme', 'breeze_site_activate');

/** Which theme page to show for this request, or null. */
function breeze_site_current() {
  if (is_front_page()) return 'home';
  if (is_page()) {
    $slug = get_post_field('post_name', get_queried_object_id());
    if ($slug === 'home' || isset(breeze_site_pages()[$slug])) return $slug;
  }
  return null;
}

add_action('template_redirect', function () {
  $path = trim((string) parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH), '/');
  $base = trim((string) parse_url(home_url('/'), PHP_URL_PATH), '/');
  if ($base !== '' && strpos($path, $base) === 0) $path = trim(substr($path, strlen($base)), '/');
  $to = breeze_site_redirects();
  if (isset($to[$path])) {
    wp_safe_redirect(home_url('/' . $to[$path]), 301);
    exit;
  }
});

/** Prints a theme page, with this site's addresses filled in and WordPress's head and footer hooks added. */
function breeze_site_render($slug) {
  $html = file_get_contents(get_template_directory() . '/pages/' . $slug . '.html');
  if ($html === false) return false;
  $canonical = $slug === 'home' ? home_url('/') : ($slug === '404' ? '' : home_url('/' . $slug . '/'));
  $html = str_replace(
    array('{{theme}}', '{{home}}', '{{canonical}}', '{{demo}}'),
    array(esc_url(get_template_directory_uri()), esc_url(untrailingslashit(home_url())), esc_url($canonical), esc_url(admin_url('admin-ajax.php?action=breeze_demo'))),
    $html
  );
  ob_start(); wp_head(); $head = ob_get_clean();
  ob_start(); wp_footer(); $foot = ob_get_clean();
  $html = preg_replace('#</head>#', $head . '</head>', $html, 1);
  $html = preg_replace('#</body>(?![\\s\\S]*</body>)#', $foot . '</body>', $html, 1);
  echo $html;
  return true;
}

/** Prints a real WordPress post (e.g. the blog) in the same layout as the theme's static pages. */
function breeze_site_render_single() {
  $html = file_get_contents(get_template_directory() . '/pages/single-post.html');
  if ($html === false) return false;
  $canonical = get_permalink();
  $html = str_replace(
    array('{{theme}}', '{{home}}', '{{canonical}}', '{{demo}}'),
    array(esc_url(get_template_directory_uri()), esc_url(untrailingslashit(home_url())), esc_url($canonical), esc_url(admin_url('admin-ajax.php?action=breeze_demo'))),
    $html
  );
  $html = str_replace('{{post_title}}', esc_html(get_the_title()), $html);
  $html = str_replace('{{post_content}}', apply_filters('the_content', get_the_content()), $html);
  ob_start(); wp_head(); $head = ob_get_clean();
  ob_start(); wp_footer(); $foot = ob_get_clean();
  $html = preg_replace('#</head>#', $head . '</head>', $html, 1);
  $html = preg_replace('#</body>(?![\\s\\S]*</body>)#', $foot . '</body>', $html, 1);
  echo $html;
  return true;
}

/** Where demo requests from the Contact page are emailed. */
if (!defined('BREEZE_DEMO_TO')) define('BREEZE_DEMO_TO', 'info@breezeestimating.ai');

/** The Contact page's demo form posts here, and the request is emailed to BREEZE_DEMO_TO. */
function breeze_site_demo_request() {
  $field = function ($k, $max = 200) {
    return mb_substr(sanitize_text_field(wp_unslash($_POST[$k] ?? '')), 0, $max);
  };
  // Bots fill in the hidden "website" field; quietly accept and drop those.
  if ($field('website') !== '') wp_send_json_success();

  $name = $field('name');
  $company = $field('company');
  $email = sanitize_email(wp_unslash($_POST['email'] ?? ''));
  $phone = $field('phone', 40);
  $size = $field('size', 40);
  $message = mb_substr(sanitize_textarea_field(wp_unslash($_POST['message'] ?? '')), 0, 4000);
  if ($name === '' || $company === '' || !is_email($email)) {
    wp_send_json_error(array('message' => 'Please fill in your name, company and a valid email.'), 400);
  }

  // At most 5 requests an hour from one address.
  $ip = sanitize_text_field(wp_unslash($_SERVER['REMOTE_ADDR'] ?? ''));
  $key = 'breeze_demo_' . md5($ip);
  $count = (int) get_transient($key);
  if ($count >= 5) wp_send_json_error(array('message' => 'Too many requests. Please email us instead.'), 429);
  set_transient($key, $count + 1, HOUR_IN_SECONDS);

  $body = "A new demo request from the website.\n\n"
    . "Name: $name\nCompany: $company\nEmail: $email\nPhone: " . ($phone !== '' ? $phone : '-') . "\nTeam size: $size\n\n"
    . ($message !== '' ? "What they'd like to see:\n$message\n" : '');
  $sent = wp_mail(
    BREEZE_DEMO_TO,
    'Demo request from ' . $company,
    $body,
    array('Reply-To: ' . str_replace(array("\r", "\n", '<', '>', '"'), '', $name) . ' <' . $email . '>')
  );
  if (!$sent) wp_send_json_error(array('message' => 'The email could not be sent.'), 500);
  wp_send_json_success();
}
add_action('wp_ajax_breeze_demo', 'breeze_site_demo_request');
add_action('wp_ajax_nopriv_breeze_demo', 'breeze_site_demo_request');

// The site map (/wp-sitemap.xml) lists only the pages this theme shows. Posts, categories and user accounts are
// left out: the theme doesn't show them, and a list of users would reveal login names.
add_filter('wp_sitemaps_add_provider', function ($provider, $name) {
  return $name === 'users' ? false : $provider;
}, 10, 2);
add_filter('wp_sitemaps_post_types', function ($types) {
  return array_intersect_key($types, array('page' => true));
});
add_filter('wp_sitemaps_taxonomies', '__return_empty_array');
add_filter('wp_sitemaps_posts_query_args', function ($args, $type) {
  if ($type === 'page') $args['post_name__in'] = array_merge(array('home'), array_keys(breeze_site_pages()));
  return $args;
}, 10, 2);

// The pages bring their own styles, title and icons, so leave out the extras WordPress adds by default.
add_action('init', function () {
  remove_action('wp_head', 'print_emoji_detection_script', 7);
  remove_action('wp_print_styles', 'print_emoji_styles');
  remove_action('wp_head', 'wp_generator');
  remove_action('wp_head', 'rel_canonical');
  remove_action('wp_head', 'wp_site_icon', 99);
});
add_action('wp_enqueue_scripts', function () {
  wp_dequeue_style('wp-block-library');
  wp_dequeue_style('global-styles');
  wp_dequeue_style('classic-theme-styles');
}, 100);
`);

writeFileSync(join(out, 'index.php'), `<?php
if (!defined('ABSPATH')) exit;
if (is_single() && breeze_site_render_single()) return;
$slug = breeze_site_current();
if ($slug && breeze_site_render($slug)) return;
status_header(404);
nocache_headers();
breeze_site_render('404');
`);

writeFileSync(join(out, 'readme.txt'), `Breeze Site (WordPress theme)

Install
1. In WordPress, go to Appearance > Themes > Add New > Upload Theme, and upload the theme zip file.
2. Activate it. The theme creates these pages if they don't exist yet, sets Home as the front page,
   and turns on /page-name/ links if they were off:
   ${['home', ...real.map((p) => p.slug)].join(', ')}
3. If an old page already uses one of those addresses (for example an old "Pricing" page), the theme
   shows the new design at that address, so nothing needs deleting.

The demo form on the Contact page emails each request to info@breezeestimating.ai, using WordPress's own
mail. If your host doesn't send email reliably, install an SMTP plugin (for example WP Mail SMTP) and connect
it to your email account. To send requests to a different address, add this line to wp-config.php:
   define('BREEZE_DEMO_TO', 'someone@breezeestimating.ai');

Old addresses ${redirects.map((p) => `/${p.slug}/`).join(' and ')} redirect to their new pages.

Search engines and speed: already built in
- Every page has its own title, description, canonical address, and sharing tags for LinkedIn, Facebook and X.
- Structured data for search engines: the company (name, logo, address, phone), the product and its plans,
  and breadcrumbs (Home > page) on every page except Home.
- A site map at /wp-sitemap.xml with just these pages, and robots.txt pointing to it.
- Images are WebP, sized for the page, and load only when scrolled into view (except the top one, which loads
  first). Fonts are stored with the theme, so no outside font service slows the page down.
- Styles and scripts have their version in the file name, so browsers can keep them cached safely.

In WordPress admin
- Settings > Reading: make sure "Discourage search engines from indexing this site" is NOT ticked.
- Caching: turn on page caching. Most hosts include it (for example SiteGround, WP Engine or Kinsta); if yours
  doesn't, install one caching plugin, such as WP Super Cache. Don't add a second one.
- Don't add an SEO plugin like Yoast or Rank Math: the theme already sets the titles, descriptions and
  structured data, and a second set would conflict.
- After the domain points at the new site, add it to Google Search Console and submit /wp-sitemap.xml.

The page text and pictures come from the theme files, not the WordPress editor. To change them, edit the
site's source files and rebuild the theme with: npm run site:build:wp
`);
console.log(`WordPress theme: ${real.length + 1} pages, ${redirects.length} redirects -> dist-wp/breeze-site`);
