/** REST client for /api (login, users, groups, history, diagnostics). */

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class Api {
  constructor() {
    this.token = null;
  }

  async request(method, path, body) {
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, 'NETWORK', 'Cannot reach the server - check the Wi-Fi connection');
    }
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) {
      const e = (data && data.error) || {};
      throw new ApiError(res.status, e.code || 'HTTP', e.message || `HTTP ${res.status}`);
    }
    return data;
  }

  register(username, password, displayName) {
    return this.request('POST', '/api/register', { username, password, displayName });
  }
  login(username, password) {
    return this.request('POST', '/api/login', { username, password });
  }
  logout() {
    return this.request('POST', '/api/logout', {});
  }
  me() {
    return this.request('GET', '/api/me');
  }
  users() {
    return this.request('GET', '/api/users');
  }
  conversations() {
    return this.request('GET', '/api/conversations');
  }
  history(convId, before = 0, limit = 200) {
    return this.request('GET', `/api/conversations/${encodeURIComponent(convId)}/messages?before=${before}&limit=${limit}`);
  }
  createGroup(name, members) {
    return this.request('POST', '/api/groups', { name, members });
  }
  addMembers(convId, members) {
    return this.request('POST', `/api/groups/${encodeURIComponent(convId)}/members`, { members });
  }
  leaveGroup(convId) {
    return this.request('POST', `/api/groups/${encodeURIComponent(convId)}/leave`, {});
  }
  postDiagnostics(result) {
    return this.request('POST', '/api/diagnostics', result);
  }
}
