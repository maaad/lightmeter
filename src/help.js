let tooltipId = 0;

export function bindMetricHelp(root) {
  const document = root.ownerDocument;
  const viewport = document.defaultView;
  const tips = {};
  let open;
  let pinned = false;

  function position() {
    const { button, tip } = open;
    if (!button.getClientRects().length) {
      close();
      return;
    }
    const rect = button.getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const edge = 8;
    const left = Math.max(edge, Math.min(rect.left + (rect.width - width) / 2, document.documentElement.clientWidth - width - edge));
    const bottom = viewport.innerHeight - height - edge;
    const preferredTop = rect.bottom <= bottom || rect.top - height < edge
      ? rect.bottom - 1 : rect.top - height + 1;
    tip.style.left = `${left}px`;
    tip.style.top = `${Math.max(edge, Math.min(preferredTop, bottom))}px`;
  }

  function outside(event) {
    if (!open.button.contains(event.target) && !open.tip.contains(event.target)) close();
  }

  function escape(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  }

  function close() {
    if (!open) return;
    open.tip.hidden = true;
    open = undefined;
    pinned = false;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape);
    viewport.removeEventListener('resize', position);
    viewport.removeEventListener('scroll', position, true);
  }

  function show(button, tip) {
    if (open?.button === button) return;
    close();
    open = { button, tip };
    tip.hidden = false;
    position();
    if (!open) return;
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    viewport.addEventListener('resize', position);
    viewport.addEventListener('scroll', position, true);
  }

  for (const button of root.querySelectorAll('[data-help]')) {
    const tip = button.nextElementSibling;
    tip.id = `slm-help-${++tooltipId}`;
    button.setAttribute('aria-describedby', tip.id);
    tips[button.dataset.help] = tip;

    function leave(event) {
      if (open?.button !== button || pinned || document.activeElement === button) return;
      if (event.relatedTarget !== button && event.relatedTarget !== tip) close();
    }

    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'touch') show(button, tip);
    });
    button.addEventListener('pointerleave', leave);
    tip.addEventListener('pointerleave', leave);
    button.addEventListener('focus', () => show(button, tip));
    button.addEventListener('blur', () => {
      if (open?.button === button) close();
    });
    button.addEventListener('click', () => {
      if (open?.button === button && pinned) close();
      else {
        show(button, tip);
        pinned = Boolean(open);
      }
    });
  }
  return tips;
}
