(function () {
  // 1. Theme Toggle
  const toggleBtn = document.getElementById('themeToggle');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', function () {
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      if (isDark) {
        document.documentElement.removeAttribute('data-theme');
        localStorage.setItem('ai-dev-notes-theme', 'light');
      } else {
        document.documentElement.setAttribute('data-theme', 'dark');
        localStorage.setItem('ai-dev-notes-theme', 'dark');
      }
    });
  }

  // 2. Home Search & Tag Filter
  const searchInput = document.getElementById('postSearchInput');
  const tagBar = document.getElementById('tagFilterBar');
  const postGrid = document.getElementById('postGrid');
  const featuredSection = document.getElementById('featuredSection');
  const visibleCount = document.getElementById('visibleCount');
  const emptyState = document.getElementById('emptyState');

  if (postGrid) {
    let activeTag = 'all';
    const cards = Array.from(postGrid.querySelectorAll('.filterable-post'));

    function applyFilter() {
      const q = (searchInput ? searchInput.value : '').trim().toLowerCase();
      let shown = 0;

      cards.forEach(function (card) {
        const title = card.dataset.title || '';
        const desc = card.dataset.desc || '';
        const tags = (card.dataset.tags || '').split(',').map(function (t) { return t.trim(); });
        const matchesTag = activeTag === 'all' || tags.includes(activeTag);
        const matchesQuery = !q || title.includes(q) || desc.includes(q) || tags.some(function (t) { return t.includes(q); });
        const ok = matchesTag && matchesQuery;
        card.hidden = !ok;
        if (ok) shown += 1;
      });

      if (featuredSection) {
        featuredSection.hidden = activeTag !== 'all' || Boolean(q);
      }
      if (visibleCount) visibleCount.textContent = String(shown);
      if (emptyState) emptyState.hidden = shown > 0;
    }

    if (searchInput) {
      searchInput.addEventListener('input', applyFilter);
    }

    if (tagBar) {
      tagBar.addEventListener('click', function (e) {
        const btn = e.target.closest('.filter-pill');
        if (!btn) return;
        activeTag = btn.dataset.tag || 'all';
        tagBar.querySelectorAll('.filter-pill').forEach(function (b) {
          b.classList.toggle('is-active', b === btn);
        });
        applyFilter();
      });
    }
  }

  // 3. Post Page Enhancements: Progress Bar, Table Wrapper, Code Copy, Sticky TOC
  const postContent = document.getElementById('postContent');
  if (postContent) {
    // Wrap tables for clean horizontal scroll on narrow screens
    postContent.querySelectorAll('table').forEach(function (table) {
      if (table.parentElement && table.parentElement.classList.contains('table-scroll')) return;
      const wrapper = document.createElement('div');
      wrapper.className = 'table-scroll';
      table.parentNode.insertBefore(wrapper, table);
      wrapper.appendChild(table);
    });

    // Add language badge and one-click copy button to all code blocks
    postContent.querySelectorAll('pre').forEach(function (pre) {
      const wrap = document.createElement('div');
      wrap.className = 'code-block-wrap';
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);

      const codeEl = pre.querySelector('code');
      const cls = `${pre.className || ''} ${codeEl ? codeEl.className : ''} ${pre.parentElement ? pre.parentElement.className : ''}`;
      const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
      if (langMatch && langMatch[1] && langMatch[1] !== 'plaintext') {
        wrap.classList.add('has-lang');
        const badge = document.createElement('span');
        badge.className = 'code-lang-badge';
        badge.textContent = langMatch[1];
        wrap.appendChild(badge);
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'code-copy-btn';
      btn.textContent = '복사';
      btn.addEventListener('click', function () {
        const code = pre.innerText || pre.textContent || '';
        navigator.clipboard.writeText(code).then(function () {
          btn.textContent = '복사됨 ✓';
          setTimeout(function () { btn.textContent = '복사'; }, 1800);
        });
      });
      wrap.appendChild(btn);
    });

    // Inject clean responsive AdSense in-article slots at ~35% and ~70% of H2 sections
    const h2List = Array.from(postContent.querySelectorAll('h2'));
    if (h2List.length >= 4) {
      const slots = [h2List[2], h2List[Math.min(h2List.length - 1, 5)]].filter(Boolean);
      slots.forEach(function (targetH2) {
        const adWrap = document.createElement('div');
        adWrap.className = 'in-article-ad';
        adWrap.style.cssText = 'margin:32px 0;text-align:center;min-height:90px;';
        adWrap.innerHTML =
          '<ins class="adsbygoogle" style="display:block;text-align:center;" data-ad-layout="in-article" data-ad-format="fluid" data-ad-client="ca-pub-4532343378290147"></ins>';
        targetH2.parentNode.insertBefore(adWrap, targetH2);
        try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch (e) {}
      });
    }

    // Build Sticky Table of Contents + Mobile Accordion TOC
    const tocList = document.getElementById('tocList');
    const tocCard = document.getElementById('tocCard');
    const mobileToc = document.getElementById('mobileToc');
    const mobileTocList = document.getElementById('mobileTocList');
    const headings = Array.from(postContent.querySelectorAll('h2, h3'));
    if (tocList && headings.length > 0) {
      const tocLinks = [];
      headings.forEach(function (h, idx) {
        if (!h.id) h.id = 'sec-' + (idx + 1);
        const a = document.createElement('a');
        a.href = '#' + h.id;
        a.className = 'toc-link' + (h.tagName === 'H3' ? ' is-h3' : '');
        a.textContent = h.textContent.trim();
        tocList.appendChild(a);
        if (mobileTocList) {
          const ma = a.cloneNode(true);
          ma.addEventListener('click', function () {
            if (mobileToc) mobileToc.open = false;
          });
          mobileTocList.appendChild(ma);
        }
        tocLinks.push({ id: h.id, el: h, link: a });
      });
      if (mobileToc) mobileToc.hidden = false;

      function updateActiveToc() {
        const scrollY = window.scrollY + 120;
        let current = tocLinks[0];
        for (let i = 0; i < tocLinks.length; i++) {
          if (tocLinks[i].el.offsetTop <= scrollY) {
            current = tocLinks[i];
          }
        }
        tocLinks.forEach(function (item) {
          item.link.classList.toggle('is-active', item === current);
        });
      }
      window.addEventListener('scroll', updateActiveToc, { passive: true });
      updateActiveToc();
    } else if (tocCard) {
      tocCard.hidden = true;
    }

    // Reading Progress Bar
    const bar = document.getElementById('readProgressBar');
    if (bar) {
      function updateProgress() {
        const docHeight = document.documentElement.scrollHeight - window.innerHeight;
        const pct = docHeight > 0 ? Math.min(100, Math.max(0, (window.scrollY / docHeight) * 100)) : 0;
        bar.style.width = pct + '%';
      }
      window.addEventListener('scroll', updateProgress, { passive: true });
      updateProgress();
    }

    // Share link copy button
    const shareBtn = document.getElementById('shareCopyBtn');
    if (shareBtn) {
      shareBtn.addEventListener('click', function () {
        navigator.clipboard.writeText(window.location.href).then(function () {
          shareBtn.textContent = '✓ 링크가 복사되었습니다';
          setTimeout(function () { shareBtn.textContent = '🔗 글 링크 복사'; }, 2000);
        });
      });
    }

    // Scroll-to-top button
    const topBtn = document.getElementById('scrollTopBtn');
    if (topBtn) {
      topBtn.addEventListener('click', function () {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }
  }
})();
