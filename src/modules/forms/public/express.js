(() => {
  'use strict';

  const MAX_ITEMS = 20;
  const form = document.getElementById('express-form');
  const itemsList = document.getElementById('items-list');
  const template = document.getElementById('item-template');
  const addButton = document.getElementById('add-item');
  const submitButton = document.getElementById('submit-button');
  const resultBox = document.getElementById('form-result');
  const token = new URLSearchParams(window.location.search).get('t');
  const dirty = new Set();
  const editRevision = new Map();
  const locallyRemoved = new Set();
  let serverDraft = null;
  let version = 0;
  let itemSequence = 0;
  let closed = false;
  let lastDisplayedQuoteVersion = 0;
  let revisionSequence = 0;

  const topFields = ['pickup', 'destination', 'deliveryTime', 'notes'];
  function markDirty(key) {
    dirty.add(key);
    editRevision.set(key, ++revisionSequence);
  }
  function newItemId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
    itemSequence += 1;
    return `cargo-${Date.now()}-${itemSequence}`;
  }
  function status(message, kind = '') {
    let box = document.getElementById('form-sync-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'form-sync-status';
      box.className = 'form-result';
      form.prepend(box);
    }
    box.textContent = message;
    box.hidden = !message;
    box.className = `form-result ${kind}`;
  }
  function updateCargoNumbers() {
    const cards = [...itemsList.querySelectorAll('.item-card')];
    cards.forEach((card, index) => {
      card.querySelector('.item-title').textContent = `Hàng hóa số ${index + 1}`;
      const remove = card.querySelector('[data-action="remove"]');
      remove.disabled = cards.length === 1;
      remove.setAttribute('aria-label', `Xóa hàng hóa số ${index + 1}`);
    });
    addButton.disabled = cards.length >= MAX_ITEMS || closed;
    addButton.setAttribute('aria-disabled', String(cards.length >= MAX_ITEMS || closed));
  }
  function bindCard(card) {
    const id = card.dataset.itemId;
    card.querySelectorAll('[data-field], [data-dimension]').forEach((input) => {
      const key = input.dataset.field || input.dataset.dimension;
      const inputId = `${id}-${key}`;
      input.id = inputId;
      const label = card.querySelector(`[data-label="${key}"]`);
      if (label) label.htmlFor = inputId;
    });
    card.querySelector('[data-action="remove"]').addEventListener('click', () => removeCargoItem(id));
    card.querySelectorAll('[data-field], [data-dimension]').forEach((input) => {
      const markFieldDirty = () => {
        if (!token) return;
        const key = input.dataset.field;
        markDirty(key === 'weight' || key === 'weightUnit' ? `items[${id}].weight` : key ? `items[${id}].${key}` : `items[${id}].dimensions`);
      };
      input.addEventListener('input', markFieldDirty);
      input.addEventListener('change', markFieldDirty);
    });
  }
  function addCargoItem(initial = null, markUserCreated = true) {
    if (itemsList.children.length >= MAX_ITEMS) return null;
    const fragment = template.content.cloneNode(true);
    const card = fragment.querySelector('.item-card');
    card.dataset.itemId = initial?.id || newItemId();
    itemsList.append(fragment);
    const created = itemsList.lastElementChild;
    bindCard(created);
    if (initial) writeItem(created, initial);
    else if (token && markUserCreated) markDirty(`items[${created.dataset.itemId}].created`);
    updateCargoNumbers();
    return created;
  }
  function removeCargoItem(itemId) {
    if (itemsList.children.length <= 1) return;
    const card = [...itemsList.querySelectorAll('.item-card')].find((node) => node.dataset.itemId === itemId);
    if (!card) return;
    if (token && serverDraft?.items.some((item) => item.id === itemId)) {
      locallyRemoved.add(itemId);
      markDirty(`items[${itemId}].removed`);
    } else if (token) {
      for (const key of [...dirty]) {
        if (key.startsWith(`items[${itemId}].`)) {
          dirty.delete(key);
          editRevision.delete(key);
        }
      }
    }
    card.remove();
    updateCargoNumbers();
  }
  function parseDecimal(raw) {
    const value = String(raw ?? '').trim();
    if (!value) return null;
    if (!/^\d+(?:[.,]\d+)?$/u.test(value)) return Number.NaN;
    const parsed = Number(value.replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  function collectFormData() {
    const items = [...itemsList.querySelectorAll('.item-card')].map((card) => {
      const weightRaw = card.querySelector('[data-field="weight"]').value;
      const dimensionInputs = [...card.querySelectorAll('[data-dimension]')];
      const dimensionsRaw = dimensionInputs.map((input) => input.value.trim());
      const dimensionsCount = dimensionsRaw.filter(Boolean).length;
      let dimensions = null;
      if (dimensionsCount > 0) {
        const parsed = dimensionsRaw.map(parseDecimal);
        dimensions = {
          length: Number.isNaN(parsed[0]) ? dimensionsRaw[0] : parsed[0],
          width: Number.isNaN(parsed[1]) ? dimensionsRaw[1] : parsed[1],
          height: Number.isNaN(parsed[2]) ? dimensionsRaw[2] : parsed[2],
        };
      }
      const parsedWeight = parseDecimal(weightRaw);
      return {
        id: card.dataset.itemId,
        name: card.querySelector('[data-field="name"]').value.trim(),
        weight: Number.isNaN(parsedWeight) ? weightRaw : parsedWeight,
        weightUnit: card.querySelector('[data-field="weightUnit"]').value,
        dimensions,
      };
    });
    return {
      pickup: document.getElementById('pickup').value.trim(),
      destination: document.getElementById('destination').value.trim(),
      items,
      deliveryTime: document.getElementById('deliveryTime').value.trim(),
      notes: document.getElementById('notes').value.trim(),
    };
  }
  function clearValidationErrors() {
    form.querySelectorAll('.field-error').forEach((element) => { element.textContent = ''; element.classList.remove('is-visible'); });
    form.querySelectorAll('.has-error').forEach((element) => element.classList.remove('has-error'));
    resultBox.textContent = '';
    resultBox.hidden = true;
    resultBox.className = 'form-result';
  }
  function showFieldError(element, message) { if (element) { element.textContent = message; element.classList.add('is-visible'); } }
  function displayValidationErrors(errors) {
    let firstError = null;
    errors.forEach((issue) => {
      let target = null;
      const itemMatch = /^items\[(\d+|[a-zA-Z0-9_-]+)\](?:\.(name|weight|weightUnit|dimensions))?$/u.exec(issue.field);
      if (itemMatch) {
        const card = /^\d+$/u.test(itemMatch[1])
          ? itemsList.querySelectorAll('.item-card')[Number(itemMatch[1])]
          : [...itemsList.querySelectorAll('.item-card')].find((node) => node.dataset.itemId === itemMatch[1]);
        if (card) { target = card.querySelector(`[data-suberror="${itemMatch[2] || 'name'}"]`); card.classList.add('has-error'); }
      } else {
        target = form.querySelector(`[data-error-for="${CSS.escape(issue.field)}"]`);
        document.getElementById(issue.field)?.classList.add('has-error');
      }
      if (target) { showFieldError(target, issue.message); if (!firstError) firstError = target; }
      else showFieldError(form.querySelector('[data-error-for="items"]'), issue.message);
    });
    if (firstError) { firstError.scrollIntoView({ behavior: 'smooth', block: 'center' }); firstError.closest('.form-section')?.querySelector('input, textarea, select')?.focus({ preventScroll: true }); }
  }
  function showSuccess(message) { resultBox.textContent = message; resultBox.classList.add('success'); resultBox.hidden = false; resultBox.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  function showError(message) { resultBox.textContent = message; resultBox.classList.add('error'); resultBox.hidden = false; resultBox.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  function showLinkedQuote(quote) {
    if (!quote || !Number.isInteger(quote.quoteVersion) || quote.quoteVersion <= lastDisplayedQuoteVersion || typeof quote.reply !== 'string' || !quote.reply) return;
    lastDisplayedQuoteVersion = quote.quoteVersion;
    showSuccess(quote.reply);
  }
  function writeItem(card, item) {
    if (!dirty.has(`items[${item.id}].name`)) card.querySelector('[data-field="name"]').value = item.name || '';
    if (!dirty.has(`items[${item.id}].weight`)) {
      card.querySelector('[data-field="weight"]').value = item.weight ?? '';
      card.querySelector('[data-field="weightUnit"]').value = item.weightUnit || 'kg';
    }
    if (!dirty.has(`items[${item.id}].dimensions`)) {
      for (const key of ['length', 'width', 'height']) card.querySelector(`[data-dimension="${key}"]`).value = item.dimensions?.[key] ?? '';
    }
  }
  function applyServerDraft(draft, nextVersion, initial = false) {
    if (!initial && nextVersion < version) return false;
    serverDraft = structuredClone(draft);
    version = nextVersion;
    for (const field of topFields) {
      if (!initial && dirty.has(field)) continue;
      const resolution = draft.addressResolution?.[field];
      document.getElementById(field).value =
        resolution && resolution.status !== 'RESOLVED'
          ? resolution.rawAddress || ''
          : draft[field] || '';
    }
    const serverIds = new Set((draft.items || []).map((item) => item.id));
    for (const card of [...itemsList.querySelectorAll('.item-card')]) {
      const id = card.dataset.itemId;
      if (serverIds.has(id)) continue;
      if (!dirty.has(`items[${id}].created`) && ![...dirty].some((key) => key.startsWith(`items[${id}].`))) card.remove();
    }
    for (const item of draft.items || []) {
      if (locallyRemoved.has(item.id)) continue;
      let card = [...itemsList.querySelectorAll('.item-card')].find((node) => node.dataset.itemId === item.id);
      if (!card) card = addCargoItem(item);
      else writeItem(card, item);
    }
    if (itemsList.children.length === 0) addCargoItem(null, false);
    updateCargoNumbers();
    return true;
  }
  function buildPatch() {
    const current = collectFormData();
    const patch = {};
    for (const field of topFields) {
      if (dirty.has(field) && current[field] !== (serverDraft?.[field] || '')) patch[field] = current[field];
    }
    const prior = new Map((serverDraft?.items || []).map((item) => [item.id, item]));
    if (locallyRemoved.size > 0) patch.removedItemIds = [...locallyRemoved];
    patch.items = current.items.filter((item) => !locallyRemoved.has(item.id)).flatMap((item) => {
      const old = prior.get(item.id);
      const entry = { id: item.id };
      if (dirty.has(`items[${item.id}].created`)) entry.name = item.name;
      if (dirty.has(`items[${item.id}].name`) && item.name !== (old?.name || '')) entry.name = item.name;
      if (dirty.has(`items[${item.id}].weight`) && (item.weight !== old?.weight || item.weightUnit !== old?.weightUnit)) {
        entry.weight = item.weight;
        entry.weightUnit = item.weightUnit;
      }
      if (dirty.has(`items[${item.id}].dimensions`) && JSON.stringify(item.dimensions) !== JSON.stringify(old?.dimensions ?? null)) entry.dimensions = item.dimensions;
      return Object.keys(entry).length > 1 ? [entry] : [];
    });
    if (patch.items.length === 0) delete patch.items;
    return patch;
  }
  function snapshotDirtyRevisions() {
    return new Map([...dirty].map((key) => [key, editRevision.get(key)]));
  }
  function clearAcceptedDirty(acceptedFields, submittedRevisions) {
    const accepted = new Set(acceptedFields || []);
    for (const field of accepted) {
      if (editRevision.get(field) !== submittedRevisions.get(field)) continue;
      dirty.delete(field);
      editRevision.delete(field);
    }
    for (const id of [...locallyRemoved]) {
      const key = `items[${id}].removed`;
      if (accepted.has(key) && editRevision.get(key) === submittedRevisions.get(key)) {
        locallyRemoved.delete(id);
        dirty.delete(key);
        editRevision.delete(key);
      }
    }
    for (const key of [...dirty]) {
      const createdMatch = /^items\[([^\]]+)\]\.created$/u.exec(key);
      if (!createdMatch || ![...accepted].some((field) => field.startsWith(`items[${createdMatch[1]}].`) && field !== key)) continue;
      if (editRevision.get(key) === submittedRevisions.get(key)) {
        dirty.delete(key);
        editRevision.delete(key);
      }
    }
  }
  async function loadLinkedDraft(initial = false) {
    const response = await fetch(`/api/forms/express/session/${encodeURIComponent(token)}`, { cache: 'no-store' });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.status !== 'ACTIVE') throw new Error(result.error || 'FORM_SESSION_EXPIRED');
    applyServerDraft(result.draft, result.version, initial);
    if (initial && Array.isArray(result.validation?.rejected)) displayValidationErrors(result.validation.rejected);
    if (Array.isArray(result.quoteHistory)) showLinkedQuote(result.quoteHistory.at(-1));
    return result;
  }
  async function pollLinkedDraft() {
    if (!token || closed || document.visibilityState !== 'visible') return;
    try {
      const result = await loadLinkedDraft(false);
      if (result.status === 'ACTIVE') status('Đã đồng bộ với phiên chat.', 'success');
    } catch { closed = true; submitButton.disabled = true; status('Liên kết form đã hết hạn hoặc phiên chat đã kết thúc. Vui lòng xin một form mới.', 'error'); }
  }
  async function submitLinkedForm() {
    const patch = buildPatch();
    const hasTopLevelChanges = Object.keys(patch).some((key) => key === 'pickup' || key === 'destination' || key === 'deliveryTime' || key === 'notes');
    const hasItemChanges = Array.isArray(patch.items) && patch.items.length > 0;
    const hasRemovals = Array.isArray(patch.removedItemIds) && patch.removedItemIds.length > 0;
    if (!hasTopLevelChanges && !hasItemChanges && !hasRemovals) {
      status('Chưa có thay đổi mới để lưu.', '');
      return;
    }
    const submittedRevisions = snapshotDirtyRevisions();
    const response = await fetch(`/api/forms/express/session/${encodeURIComponent(token)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version, patch }),
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 409) {
      applyServerDraft(result.draft, result.version, false);
      status('Draft đã được cập nhật ở phiên chat. Nội dung bạn đang sửa được giữ lại; hãy kiểm tra và nhấn lưu lại.', 'error');
      return;
    }
    if (response.status === 410) { closed = true; submitButton.disabled = true; showError('Liên kết form đã hết hạn hoặc phiên chat đã kết thúc.'); return; }
    if (!response.ok) throw new Error('FORM_PATCH_FAILED');
    const applied = applyServerDraft(result.draft, result.version, false);
    const latestDraft = applied ? result.draft : serverDraft;
    const latestVersion = applied ? result.version : version;
    clearAcceptedDirty(result.acceptedFields, submittedRevisions);
    if (latestDraft) applyServerDraft(latestDraft, latestVersion, false);
    showLinkedQuote(result.quote);
    if (!result.quote && Array.isArray(result.quoteHistory)) showLinkedQuote(result.quoteHistory.at(-1));
    if (Array.isArray(result.rejected) && result.rejected.length) {
      displayValidationErrors(result.rejected);
      status('Một số trường chưa được lưu. Hãy sửa các mục được đánh dấu rồi gửi lại.', 'error');
    } else showSuccess('Đã lưu thông tin vào phiên chat. Bạn có thể quay lại cửa sổ chat để tiếp tục.');
  }
  async function submitForm(event) {
    event.preventDefault();
    if (closed) return;
    clearValidationErrors();
    submitButton.disabled = true;
    submitButton.textContent = token ? 'Đang đồng bộ...' : 'Đang kiểm tra...';
    try {
      if (token) { await submitLinkedForm(); return; }
      const response = await fetch('/api/forms/express/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collectFormData()) });
      const result = await response.json();
      if (response.ok && result.status === 'VALID') { showSuccess('Thông tin đã được kiểm tra hợp lệ. Đây là bản thử nghiệm, chưa tạo đơn hàng.'); return; }
      if (response.status === 422 && Array.isArray(result.rejected)) { displayValidationErrors(result.rejected); return; }
      if (response.status === 413) { showError('Dữ liệu gửi lên quá lớn. Vui lòng rút gọn nội dung rồi thử lại.'); return; }
      throw new Error('FORM_REQUEST_FAILED');
    } catch { showError('Không thể lưu hoặc kiểm tra thông tin. Vui lòng thử lại.'); }
    finally { if (!closed) { submitButton.disabled = false; submitButton.textContent = token ? 'Lưu thông tin' : 'Gửi yêu cầu'; } }
  }

  for (const field of topFields) {
    const input = document.getElementById(field);
    input.addEventListener('input', () => { if (token) markDirty(field); });
  }
  addButton.addEventListener('click', () => addCargoItem());
  form.addEventListener('submit', submitForm);
  if (token) {
    submitButton.textContent = 'Lưu thông tin';
    loadLinkedDraft(true).then(() => {
      status('Form đã nối với phiên chat. Thông tin được đồng bộ khi bạn lưu.', 'success');
      const pollTimer = window.setInterval(pollLinkedDraft, 3_000);
      window.addEventListener('pagehide', () => window.clearInterval(pollTimer), { once: true });
    }).catch(() => { closed = true; submitButton.disabled = true; status('Liên kết form không hợp lệ hoặc phiên chat đã kết thúc. Vui lòng xin một form mới.', 'error'); });
  } else addCargoItem();
})();
