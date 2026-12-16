// Shipping dropdown — as shipped in the "header refactor" release.
// The toggle button was renamed from #shipping-btn to #shipping-toggle,
// but this file still looks up the old id, so no click handler is ever attached.
(function () {
  const toggle = document.querySelector('#shipping-btn'); // stale selector → null
  toggle?.addEventListener('click', () => {
    window.checkout.setOpen(!window.checkout.isOpen());
  });
})();
