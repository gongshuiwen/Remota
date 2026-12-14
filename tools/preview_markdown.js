(() => {
  const version = document.querySelector(
    'meta[name="markdown-version"]',
  ).content;
  const positionKey = () => 'remota:markdown-position:' + location.href;
  let checking = false;
  let reloading = false;
  let composing = false;
  let restoreSearch;
  let searchSelection;

  function highlightWords(link, words) {
    const text = link.textContent;
    if (!words.length) {
      link.textContent = text;
      return;
    }
    const folded = text.toLowerCase();
    // Lowercasing can expand a character; keep offsets in the original text.
    const offsets = [];
    let offset = 0;
    for (const character of text) {
      const range = [offset, offset + character.length];
      for (let index = 0; index < character.toLowerCase().length; index++)
        offsets.push(range);
      offset += character.length;
    }
    const ranges = [];
    for (const word of words) {
      let start = folded.indexOf(word);
      while (start !== -1) {
        ranges.push([offsets[start][0], offsets[start + word.length - 1][1]]);
        start = folded.indexOf(word, start + 1);
      }
    }
    const merged = [];
    for (const range of ranges.sort((a, b) => a[0] - b[0])) {
      const previous = merged.at(-1);
      if (previous && range[0] <= previous[1])
        previous[1] = Math.max(previous[1], range[1]);
      else merged.push([...range]);
    }
    const parts = [];
    let end = 0;
    for (const [start, stop] of merged) {
      const mark = document.createElement('mark');
      mark.textContent = text.slice(start, stop);
      parts.push(text.slice(end, start), mark);
      end = stop;
    }
    parts.push(text.slice(end));
    link.replaceChildren(...parts);
  }

  const contents = document.getElementById('document-toc');
  const search = document.getElementById('toc-search');
  if (contents) {
    const narrow = matchMedia('(max-width: 800px)');
    const links = Array.from(contents.querySelectorAll('a[data-heading-id]'));
    const entries = links
      .map((link) => ({
        link,
        heading: document.getElementById(link.dataset.headingId),
      }))
      .filter((entry) => entry.heading);
    const navigation = contents.querySelector('.toc-nav');
    let current;
    let scheduled = false;

    function revealLink(link) {
      if (!contents.open || !link) return;
      const item = link.getBoundingClientRect();
      const viewport = navigation.getBoundingClientRect();
      if (item.height > viewport.height - 16 || item.top < viewport.top + 8) {
        navigation.scrollTop += item.top - viewport.top - 8;
      } else if (item.bottom > viewport.bottom - 8) {
        navigation.scrollTop += item.bottom - viewport.bottom + 8;
      }
    }

    function revealCurrent() {
      revealLink(
        searchSelection ?? (!search?.value.trim() ? current?.link : undefined),
      );
    }

    function select() {
      if (!entries.length) return;
      const readingTop =
        parseFloat(getComputedStyle(entries[0].heading).scrollMarginTop) || 24;
      let active = entries[0];
      for (const entry of entries) {
        if (entry.heading.getBoundingClientRect().top > readingTop + 1) break;
        active = entry;
      }
      if (
        window.scrollY > 0 &&
        window.scrollY + window.innerHeight >=
          document.documentElement.scrollHeight - 2
      ) {
        active = entries.at(-1);
      }
      if (current !== active) {
        for (const link of links) {
          if (link === active.link)
            link.setAttribute('aria-current', 'location');
          else link.removeAttribute('aria-current');
        }
        current = active;
      }
      revealCurrent();
    }

    function scheduleSelection() {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        select();
      });
    }

    if (search) {
      const status = document.getElementById('toc-search-status');
      let matches = links;
      function focusHeading(heading) {
        if (!heading) return;
        if (narrow.matches) contents.open = false;
        heading.setAttribute('tabindex', '-1');
        heading.focus({ preventScroll: true });
      }
      function choose(link, announce = false) {
        searchSelection = link;
        for (const item of links) {
          if (item === link) item.setAttribute('data-search-selected', 'true');
          else item.removeAttribute('data-search-selected');
        }
        if (announce && link) {
          status.hidden = false;
          status.textContent = `第 ${matches.indexOf(link) + 1}/${matches.length} 项：${link.textContent}`;
        }
        revealCurrent();
      }
      function filter() {
        const words = search.value
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        matches = links.filter((link) =>
          words.every((word) => link.textContent.toLowerCase().includes(word)),
        );
        for (const link of links) {
          link.closest('li').hidden = true;
          highlightWords(link, words);
        }
        for (const link of matches) {
          for (
            let item = link.closest('li');
            item;
            item = item.parentElement.closest('li')
          ) {
            item.hidden = false;
          }
        }
        status.hidden = !words.length;
        status.textContent = words.length
          ? matches.length
            ? `匹配 ${matches.length} 个章节`
            : '没有匹配的章节'
          : '';
        navigation.scrollTop = 0;
        choose(words.length ? matches[0] : undefined);
      }
      search.addEventListener('input', filter);
      search.addEventListener('compositionstart', () => {
        composing = true;
      });
      search.addEventListener('compositionend', () => {
        // The next poll runs after the IME's final input event.
        composing = false;
      });
      search.addEventListener('keydown', (event) => {
        if (event.isComposing || composing) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          if (!matches.length) return;
          const index = matches.indexOf(searchSelection);
          const down = event.key === 'ArrowDown';
          const next =
            index < 0
              ? down
                ? 0
                : matches.length - 1
              : (index + (down ? 1 : -1) + matches.length) % matches.length;
          choose(matches[next], true);
        } else if (event.key === 'Enter') {
          event.preventDefault();
          const link = searchSelection ?? matches[0];
          if (link) {
            link.click();
            focusHeading(document.getElementById(link.dataset.headingId));
          }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          const hadQuery = search.value !== '';
          search.value = '';
          filter();
          if (!hadQuery) {
            select();
            focusHeading(current?.heading);
          }
        }
      });
      window.addEventListener('keydown', (event) => {
        if (
          event.key !== '/' ||
          event.defaultPrevented ||
          event.isComposing ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.repeat
        )
          return;
        const target = event.target;
        if (
          target?.isContentEditable ||
          target?.closest?.(
            'input, textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"]',
          )
        )
          return;
        event.preventDefault();
        contents.open = true;
        search.focus({ preventScroll: true });
        search.select();
      });
      contents.addEventListener('click', (event) => {
        const link = event.target.closest('a[data-heading-id]');
        if (search.value.trim() && matches.includes(link)) choose(link);
      });
      restoreSearch = (value, selectedId) => {
        search.value = value;
        filter();
        const selected = matches.find(
          (link) => link.dataset.headingId === selectedId,
        );
        if (selected) choose(selected);
      };
    }

    const resize = () => {
      contents.open = !narrow.matches;
      scheduleSelection();
    };
    resize();
    narrow.addEventListener('change', resize);
    window.addEventListener(
      'scroll',
      () => {
        if (searchSelection && !search?.value.trim()) {
          searchSelection.removeAttribute('data-search-selected');
          searchSelection = undefined;
          const status = document.getElementById('toc-search-status');
          status.hidden = true;
          status.textContent = '';
        }
        scheduleSelection();
      },
      { passive: true },
    );
    window.addEventListener('resize', scheduleSelection);
    window.addEventListener('pageshow', scheduleSelection);
    window.addEventListener('hashchange', scheduleSelection);
    contents.addEventListener('toggle', revealCurrent);
    contents.addEventListener('click', (event) => {
      if (narrow.matches && event.target.closest('a[data-heading-id]'))
        contents.open = false;
    });
  }

  try {
    const key = positionKey();
    const position = JSON.parse(sessionStorage.getItem(key));
    sessionStorage.removeItem(key);
    if (position) {
      if (contents && typeof position.contentsOpen === 'boolean')
        contents.open = position.contentsOpen;
      restoreSearch?.(position.search ?? '', position.selection);
      const restoration = history.scrollRestoration;
      history.scrollRestoration = 'manual';
      window.addEventListener(
        'pageshow',
        () => {
          requestAnimationFrame(() => {
            const heading = document.getElementById(position.id);
            window.scrollTo(
              position.x,
              heading
                ? window.scrollY +
                    heading.getBoundingClientRect().top -
                    position.top
                : position.y,
            );
            if (search) {
              if (position.searchFocused && contents?.open)
                search.focus({ preventScroll: true });
              if (position.searchStart != null)
                search.setSelectionRange(
                  position.searchStart,
                  position.searchEnd,
                  position.searchDirection,
                );
            }
            history.scrollRestoration = restoration;
          });
        },
        { once: true },
      );
    }
  } catch {
    // Storage can be unavailable; native anchor navigation still works.
  }

  async function checkForChanges() {
    if (checking || reloading || document.hidden || composing) return;
    checking = true;
    try {
      const response = await fetch(location.href, {
        method: 'HEAD',
        cache: 'no-store',
        headers: { 'If-None-Match': version },
      });
      const current = response.headers.get('etag');
      if (!response.ok || !current || current === version || composing) return;
      reloading = true;
      const heading = Array.from(document.querySelectorAll('main [id]'))
        .reverse()
        .find((element) => element.getBoundingClientRect().top <= 24);
      try {
        sessionStorage.setItem(
          positionKey(),
          JSON.stringify({
            x: window.scrollX,
            y: window.scrollY,
            id: heading?.id,
            top: heading?.getBoundingClientRect().top,
            search: search?.value,
            selection: searchSelection?.dataset.headingId,
            contentsOpen: contents?.open,
            searchFocused: document.activeElement === search,
            searchStart: search?.selectionStart,
            searchEnd: search?.selectionEnd,
            searchDirection: search?.selectionDirection,
          }),
        );
      } catch {
        // Refresh also works when the browser blocks session storage.
      }
      location.reload();
    } catch {
      // Retry after a preview restart or an interrupted save.
    } finally {
      checking = false;
    }
  }

  setInterval(checkForChanges, 1000);
  document.addEventListener('visibilitychange', checkForChanges);
})();
