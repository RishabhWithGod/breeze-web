// The app's own design system first, then the marketing layouts on top.
import '../../src/styles/global.css';
import '../../src/styles/theme.css';
import './site.css';

const root = document.documentElement;

// Phone menu.
const menuBtn = document.querySelector<HTMLButtonElement>('.s-menu-btn');
menuBtn?.addEventListener('click', () => {
  const open = menuBtn.getAttribute('aria-expanded') !== 'true';
  menuBtn.setAttribute('aria-expanded', String(open));
  menuBtn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
  document.body.classList.toggle('menu-open', open);
});
document.querySelectorAll('#s-nav a').forEach((a) => a.addEventListener('click', () => {
  document.body.classList.remove('menu-open');
  menuBtn?.setAttribute('aria-expanded', 'false');
}));

// Header gets a shadow once the page scrolls.
const header = document.querySelector('.s-header');
const onScroll = () => header?.classList.toggle('is-scrolled', window.scrollY > 8);
onScroll();
window.addEventListener('scroll', onScroll, { passive: true });

// Sections fade in as they arrive (skipped when the visitor prefers less motion).
const reveal = document.querySelectorAll<HTMLElement>('[data-reveal]');
if ('IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
  root.classList.add('can-reveal');
  const io = new IntersectionObserver((entries) => entries.forEach((e) => {
    if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); }
  }), { rootMargin: '0px 0px -8% 0px' });
  reveal.forEach((el) => io.observe(el));
}

// Feature tabs on the home page.
document.querySelectorAll<HTMLElement>('[data-tabs]').forEach((box) => {
  const tabs = [...box.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const panels = [...box.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
  const pick = (i: number, focus = false) => {
    tabs.forEach((t, j) => { t.setAttribute('aria-selected', String(i === j)); t.tabIndex = i === j ? 0 : -1; });
    panels.forEach((p, j) => { p.hidden = i !== j; });
    if (focus) tabs[i].focus();
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => pick(i));
    t.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); pick((i + 1) % tabs.length, true); }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); pick((i - 1 + tabs.length) % tabs.length, true); }
    });
  });
});

// Demo request. On WordPress the form has a data-endpoint and is emailed to us from the server. The plain HTML site
// has no server, so there (or if sending fails) the visitor's email app opens with the request filled in.
const form = document.querySelector<HTMLFormElement>('#demo-form');
form?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!form.reportValidity()) return;
  const d = new FormData(form);
  const v = (k: string) => String(d.get(k) ?? '').trim();
  const done = form.querySelector<HTMLElement>('.form-done');
  const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  const say = (text: string) => { if (done) { done.textContent = text; done.removeAttribute('hidden'); } };
  const endpoint = form.dataset.endpoint;
  if (endpoint) {
    if (button) button.disabled = true;
    try {
      const res = await fetch(endpoint, { method: 'POST', body: d, credentials: 'same-origin' });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        form.reset();
        say("Thanks! We've got your request and will reply within one business day.");
        return;
      }
    } catch { /* fall back to the email app below */ } finally {
      if (button) button.disabled = false;
    }
  }
  const body = [`Name: ${v('name')}`, `Company: ${v('company')}`, `Email: ${v('email')}`, `Phone: ${v('phone')}`, `Crew size: ${v('size')}`, '', v('message')].join('\n');
  window.location.href = `mailto:info@breezeestimating.ai?subject=${encodeURIComponent(`Demo request from ${v('company') || v('name')}`)}&body=${encodeURIComponent(body)}`;
  say("Thanks! Your email app should open with your request filled in. Just press send. If it doesn't open, email us at info@breezeestimating.ai.");
});
