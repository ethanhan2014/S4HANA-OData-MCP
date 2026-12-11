const api = '/odata/v4/whitelist-config';
const status = document.querySelector('#status');
const form = document.querySelector('#service-form');
const catalogForm = document.querySelector('#catalog-form');
const saveButton = document.querySelector('#save');
const cancelButton = document.querySelector('#cancel');
let editingId = null;
let catalogEntries = [];

function message(text, error = false) {
  status.textContent = text;
  status.classList.toggle('error', error);
}

async function request(path, options = {}) {
  const headers = { Accept: 'application/json', ...options.headers };
  if (options.method && options.method !== 'GET') {
    const tokenResponse = await fetch(`${api}/`, { headers: { 'X-CSRF-Token': 'Fetch' } });
    if (!tokenResponse.ok) throw new Error('Your session could not be verified. Sign in again.');
    const token = tokenResponse.headers.get('X-CSRF-Token');
    if (token) headers['X-CSRF-Token'] = token;
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(`${api}${path}`, { ...options, headers });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error?.message || `Request failed (${response.status}).`);
  }
  return response.status === 204 ? null : response.json();
}

const odataString = value => `'${String(value).replace(/'/g, "''")}'`;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, className, onClick) {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', async () => {
    node.disabled = true;
    try { await onClick(); } catch (error) { message(error.message, true); } finally { node.disabled = false; }
  });
  return node;
}

function formValue() {
  const data = Object.fromEntries(new FormData(form));
  return {
    ID: data.ID, name: data.name, destination: data.destination, odataVersion: data.odataVersion, servicePath: data.servicePath,
    description: data.description, tags: data.tags.split(',').map(tag => tag.trim()).filter(Boolean),
    maxPageSize: data.maxPageSize ? Number(data.maxPageSize) : null
  };
}

function fillForm(service) {
  for (const [name, value] of Object.entries(service)) {
    if (form.elements[name]) form.elements[name].value = Array.isArray(value) ? value.join(', ') : value ?? '';
  }
}

function startEdit(service) {
  editingId = service.ID;
  fillForm(service);
  form.elements.ID.readOnly = true;
  saveButton.textContent = 'Save changes';
  cancelButton.hidden = false;
  document.querySelector('#form-title').textContent = `Edit ${service.name}`;
  form.scrollIntoView({ behavior: 'smooth' });
}

function stopEdit() {
  editingId = null;
  form.reset();
  form.elements.ID.readOnly = false;
  saveButton.textContent = 'Add service';
  cancelButton.hidden = true;
  document.querySelector('#form-title').textContent = 'Add a service';
}

function serviceRow(service) {
  const row = document.createElement('tr');
  const name = element('td', service.name);
  name.append(element('small', service.ID));
  if (service.description) name.append(element('p', service.description));
  row.append(name, element('td', service.destination), element('td', service.servicePath, 'path'), element('td', service.odataVersion.toUpperCase()));
  const actions = element('div', undefined, 'row-actions');
  actions.append(
    button('Edit', 'secondary', async () => startEdit(service)),
    button('Refresh metadata', 'secondary', async () => {
      const result = await request('/refreshMetadata', { method: 'POST', body: JSON.stringify({ ID: service.ID }) });
      message(`${service.name}: metadata reloaded, ${result.value} entity sets.`);
    }),
    button('Remove', 'remove', async () => {
      if (!confirm(`Remove ${service.name} from the registry?`)) return;
      await request(`/Services(${encodeURIComponent(odataString(service.ID))})`, { method: 'DELETE' });
      await refresh();
      message(`${service.name} removed.`);
    })
  );
  const cell = element('td');
  cell.append(actions);
  row.append(cell);
  return row;
}

async function refresh() {
  const result = await request('/Services?$orderby=name');
  document.querySelector('#services').replaceChildren(...result.value.map(serviceRow));
  document.querySelector('#empty').hidden = result.value.length > 0;
}

const suggestedId = entry => (entry.technicalName.split(' ')[0] || entry.title)
  .replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[^A-Za-z]+/, '').slice(0, 80).toLowerCase() || 'service';

function useCatalogEntry(entry) {
  stopEdit();
  fillForm({
    ID: suggestedId(entry), name: entry.title || entry.technicalName, destination: catalogForm.elements.destination.value,
    odataVersion: entry.odataVersion, servicePath: entry.servicePath, description: entry.title
  });
  form.scrollIntoView({ behavior: 'smooth' });
  message('Review the description for AI agents, then add the service.');
}

function renderCatalog() {
  const filter = document.querySelector('#catalog-filter').value.trim().toLowerCase();
  const rows = catalogEntries.filter(entry => !filter || `${entry.title} ${entry.technicalName}`.toLowerCase().includes(filter)).slice(0, 200).map(entry => {
    const row = document.createElement('tr');
    const title = element('td', entry.title || entry.technicalName);
    title.append(element('small', entry.technicalName));
    const action = element('td');
    action.append(button('Use', 'secondary', async () => useCatalogEntry(entry)));
    row.append(title, element('td', entry.servicePath, 'path'), action);
    return row;
  });
  document.querySelector('#catalog').replaceChildren(...rows);
}

catalogForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = catalogForm.querySelector('button');
  submit.disabled = true;
  try {
    const { destination, odataVersion } = Object.fromEntries(new FormData(catalogForm));
    const result = await request(`/catalog(destination=${encodeURIComponent(odataString(destination))},odataVersion=${encodeURIComponent(odataString(odataVersion))})`);
    catalogEntries = result.value;
    document.querySelector('#catalog-table').hidden = false;
    document.querySelector('#catalog-filter-label').hidden = false;
    renderCatalog();
    message(`${catalogEntries.length} activated ${odataVersion.toUpperCase()} services found on ${destination}.`);
  } catch (error) { message(error.message, true); }
  finally { submit.disabled = false; }
});

document.querySelector('#catalog-filter').addEventListener('input', renderCatalog);

form.addEventListener('submit', async event => {
  event.preventDefault();
  saveButton.disabled = true;
  try {
    const service = formValue();
    if (editingId) {
      const { ID, ...changes } = service;
      await request(`/Services(${encodeURIComponent(odataString(editingId))})`, { method: 'PATCH', body: JSON.stringify(changes) });
    } else {
      await request('/Services', { method: 'POST', body: JSON.stringify(service) });
    }
    message(`${service.name} ${editingId ? 'updated' : 'added'}.`);
    stopEdit();
    await refresh();
  } catch (error) { message(error.message, true); }
  finally { saveButton.disabled = false; }
});

cancelButton.addEventListener('click', stopEdit);
document.querySelector('#clear-cache').addEventListener('click', async event => {
  const clear = event.currentTarget;
  clear.disabled = true;
  try {
    const result = await request('/clearCache', { method: 'POST', body: '{}' });
    await refresh();
    message(`Cache cleared: service list and metadata for ${result.value} services will reload on next use.`);
  } catch (error) { message(error.message, true); }
  finally { clear.disabled = false; }
});
document.querySelector('#refresh').addEventListener('click', () => refresh().catch(error => message(error.message, true)));

async function initialize() {
  const backends = await request('/backends()');
  for (const select of document.querySelectorAll('.systems')) {
    select.replaceChildren(...backends.value.map(backend => {
      const option = element('option', `${backend.name} (${backend.authentication})`);
      option.value = backend.name;
      return option;
    }));
  }
  if (backends.value.length === 0) message('No SAP systems found. Add mcp.backend=true to a BTP destination.', true);
  await refresh();
}
initialize().catch(error => message(error.message, true));
