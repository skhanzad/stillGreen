// Shared checkout logic: loads shipping rates, renders options, keeps the total in sync.
(function () {
  const SUBTOTAL = 37;
  const list = document.querySelector('#shipping-options');
  const toggle = document.querySelector('#shipping-toggle');
  const choice = document.querySelector('#shipping-choice');
  const shippingCost = document.querySelector('[data-testid="shipping-cost"]');
  const total = document.querySelector('[data-testid="order-total"]');
  const continueButton = document.querySelector('#continue');

  const money = (value) => (value === 0 ? 'Free' : `$${value.toFixed(2)}`);

  function setOpen(open) {
    list.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.closest('.dropdown').dataset.open = String(open);
  }

  function select(rate) {
    choice.textContent = `${rate.label} · ${money(rate.price)}`;
    shippingCost.textContent = money(rate.price);
    total.textContent = `$${(SUBTOTAL + rate.price).toFixed(2)}`;
    continueButton.disabled = false;
    setOpen(false);
  }

  function render(rates) {
    list.replaceChildren(
      ...rates.map((rate) => {
        const item = document.createElement('li');
        item.setAttribute('role', 'option');
        item.dataset.rate = rate.id;
        item.innerHTML = `<span class="opt-label"></span><span class="opt-eta"></span><span class="opt-price"></span>`;
        item.querySelector('.opt-label').textContent = rate.label;
        item.querySelector('.opt-eta').textContent = rate.eta;
        item.querySelector('.opt-price').textContent = money(rate.price);
        item.addEventListener('click', () => select(rate));
        return item;
      }),
    );
  }

  fetch('/api/shipping-rates')
    .then((response) => response.json())
    .then(render);

  window.checkout = { setOpen, isOpen: () => !list.hidden };
})();
