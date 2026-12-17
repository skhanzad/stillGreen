// Shipping dropdown — fixed build: the handler is attached to the real toggle.
(function () {
  const toggle = document.querySelector('#shipping-toggle');
  toggle.addEventListener('click', () => {
    window.checkout.setOpen(!window.checkout.isOpen());
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') window.checkout.setOpen(false);
  });
})();
