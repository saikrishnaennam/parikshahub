import { useEffect, useState } from 'react';

const API = {
  identity: import.meta.env.VITE_IDENTITY_URL ?? 'http://localhost:3001',
  allocation: import.meta.env.VITE_ALLOCATION_URL ?? 'http://localhost:3002',
  scoring: import.meta.env.VITE_SCORING_URL ?? 'http://localhost:3003',
  notification: import.meta.env.VITE_NOTIFICATION_URL ?? 'http://localhost:3004',
  simulators: import.meta.env.VITE_SIMULATORS_URL ?? 'http://localhost:3005',
};

type Role = 'candidate' | 'admin' | 'hub' | 'department';

interface TraceResult {
  endpoint: string;
  status: number;
  latencyMs: number;
  correlationId: string;
  data: unknown;
}

export function App() {
  const [role, setRole] = useState<Role>('candidate');
  const [userId, setUserId] = useState('11111111-1111-1111-1111-111111111111');
  const [token, setToken] = useState('');
  const [health, setHealth] = useState<Record<string, boolean>>({});
  const [trace, setTrace] = useState<TraceResult>({
    endpoint: 'READY',
    status: 200,
    latencyMs: 0,
    correlationId: '—',
    data: { message: 'Select a role above to authenticate and test ParikshaHub workflows.' },
  });

  // Candidate form state
  const [fullName, setFullName] = useState('Aarav Sharma');
  const [email, setEmail] = useState('aarav.sharma@example.com');
  const [dob, setDob] = useState('1999-05-14');
  const [phone, setPhone] = useState('+919876543210');
  const [pref1, setPref1] = useState('D1');
  const [pref2, setPref2] = useState('D2');
  const [pref3, setPref3] = useState('D3');
  const [groundFloor, setGroundFloor] = useState(false);
  const [scribe, setScribe] = useState(false);
  const [waiver, setWaiver] = useState(false);

  // Lookup & Admin state
  const [rollNo, setRollNo] = useState('SSRB26-T4201');
  const [qrToken, setQrToken] = useState('');
  const [virtualTime, setVirtualTime] = useState('2026-12-20T10:00:00.000Z');
  const [centreCancelId, setCentreCancelId] = useState('CTR-42-1');
  const [deptId, setDeptId] = useState('DEPT_01');
  const [gwTimeout, setGwTimeout] = useState(false);
  const [deptDown, setDeptDown] = useState(false);

  async function checkHealth() {
    const entries = await Promise.all(
      Object.entries(API).map(async ([name, url]) => {
        try {
          const r = await fetch(`${url}/health`);
          return [name, r.ok] as const;
        } catch {
          return [name, false] as const;
        }
      })
    );
    setHealth(Object.fromEntries(entries));
  }

  useEffect(() => {
    checkHealth();
    const id = setInterval(checkHealth, 15000);
    return () => clearInterval(id);
  }, []);

  async function callApi(url: string, options: RequestInit = {}) {
    const start = performance.now();
    const corrId = crypto.randomUUID();
    const res = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'X-Correlation-ID': corrId,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers ?? {}),
      },
    });
    const latencyMs = Math.round(performance.now() - start);
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // plain text
    }
    setTrace({
      endpoint: `${options.method ?? 'GET'} ${url}`,
      status: res.status,
      latencyMs,
      correlationId: res.headers.get('X-Correlation-ID') ?? corrId,
      data: parsed,
    });
  }

  async function login(selectedRole: Role) {
    setRole(selectedRole);
    const id =
      selectedRole === 'candidate'
        ? userId
        : selectedRole === 'admin'
          ? 'admin-controller'
          : selectedRole === 'hub'
            ? 'hub-01'
            : deptId;

    const start = performance.now();
    const res = await fetch(`${API.identity}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: id,
        role: selectedRole,
        deptId: selectedRole === 'department' ? deptId : undefined,
      }),
    });
    const data = (await res.json()) as { token: string };
    setToken(data.token);
    setTrace({
      endpoint: `POST ${API.identity}/auth/login`,
      status: res.status,
      latencyMs: Math.round(performance.now() - start),
      correlationId: res.headers.get('X-Correlation-ID') ?? '—',
      data: { authenticatedAs: selectedRole, userId: id, jwtIssued: true },
    });
  }

  return (
    <div>
      <header className="topbar">
        <div className="brand">
          <h1>ParikshaHub</h1>
          <p>Saptagiri State Recruitment Board • Fault-Tolerant Exam Platform</p>
        </div>
        <div className="health-strip">
          {Object.entries(API).map(([name]) => (
            <span key={name} className="health-pill">
              <span className={`dot ${health[name] ? 'up' : 'down'}`} />
              {name}
            </span>
          ))}
        </div>
      </header>

      <main className="container">
        <div className="role-bar">
          <div className="tabs">
            {(['candidate', 'admin', 'hub', 'department'] as Role[]).map((r) => (
              <button
                key={r}
                className={`tab-btn ${role === r ? 'active' : ''}`}
                onClick={() => login(r)}
              >
                {r === 'candidate'
                  ? 'Candidate Portal'
                  : r === 'admin'
                    ? 'Exam Controller (Admin)'
                    : r === 'hub'
                      ? 'Scanning Hub'
                      : 'Recruiting Department'}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className={`badge ${token ? 'ok' : 'warn'}`}>
              {token ? `JWT Active (${role.toUpperCase()})` : 'Not Authenticated'}
            </span>
          </div>
        </div>

        <div className="grid-main">
          <div>
            {role === 'candidate' && (
              <>
                <div className="card">
                  <h2>1. Applicant Registration & Fee Payment</h2>
                  <div className="form-grid">
                    <div className="field">
                      <label>Applicant UUID</label>
                      <input value={userId} onChange={(e) => setUserId(e.target.value)} />
                    </div>
                    <div className="field">
                      <label>Full Name</label>
                      <input value={fullName} onChange={(e) => setFullName(e.target.value)} />
                    </div>
                    <div className="field">
                      <label>Email</label>
                      <input value={email} onChange={(e) => setEmail(e.target.value)} />
                    </div>
                    <div className="field">
                      <label>Date of Birth</label>
                      <input value={dob} onChange={(e) => setDob(e.target.value)} />
                    </div>
                    <div className="field">
                      <label>Phone</label>
                      <input value={phone} onChange={(e) => setPhone(e.target.value)} />
                    </div>
                    <div className="field">
                      <label>District Preferences (1, 2, 3)</label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input value={pref1} onChange={(e) => setPref1(e.target.value)} style={{ width: '33%' }} />
                        <input value={pref2} onChange={(e) => setPref2(e.target.value)} style={{ width: '33%' }} />
                        <input value={pref3} onChange={(e) => setPref3(e.target.value)} style={{ width: '33%' }} />
                      </div>
                    </div>
                  </div>
                  <div className="checkbox-row">
                    <label>
                      <input type="checkbox" checked={groundFloor} onChange={(e) => setGroundFloor(e.target.checked)} />
                      Ground-Floor Accessibility
                    </label>
                    <label>
                      <input type="checkbox" checked={scribe} onChange={(e) => setScribe(e.target.checked)} />
                      Requires Scribe
                    </label>
                    <label>
                      <input type="checkbox" checked={waiver} onChange={(e) => setWaiver(e.target.checked)} />
                      Fee Waiver Eligible
                    </label>
                  </div>
                  <div className="btn-row">
                    <button
                      className="btn"
                      onClick={() =>
                        callApi(`${API.identity}/applicants`, {
                          method: 'POST',
                          body: JSON.stringify({
                            id: userId,
                            email,
                            fullName,
                            dob,
                            phone,
                            prefDistrict1: pref1,
                            prefDistrict2: pref2,
                            prefDistrict3: pref3,
                            disabilityGroundFloor: groundFloor,
                            requiresScribe: scribe,
                            feeWaiverEligible: waiver,
                          }),
                        })
                      }
                    >
                      Register Applicant
                    </button>
                    <button
                      className="btn secondary"
                      onClick={() =>
                        callApi(`${API.identity}/payments/initiate`, {
                          method: 'POST',
                          body: JSON.stringify({ applicantId: userId, purpose: 'EXAM_FEE', purposeRef: 'SSRB26' }),
                        })
                      }
                    >
                      Pay Exam Fee (₹500)
                    </button>
                    <button
                      className="btn secondary"
                      onClick={() =>
                        callApi(`${API.identity}/applicants/${userId}/photo`, {
                          method: 'PUT',
                          body: JSON.stringify({ photoBase64: `updated-photo-${Date.now()}` }),
                        })
                      }
                    >
                      Update Photo (Priority-10)
                    </button>
                  </div>
                </div>

                <div className="card">
                  <h2>2. Admit Card, QR Verification & Result Lookup</h2>
                  <div className="btn-row" style={{ marginBottom: 12 }}>
                    <button className="btn" onClick={() => callApi(`${API.allocation}/admit-cards/${userId}/status`)}>
                      Check Admit Card Status (Redis)
                    </button>
                    <button className="btn secondary" onClick={() => callApi(`${API.identity}/payments/${userId}`)}>
                      View Payment Ledger
                    </button>
                  </div>
                  <div className="form-grid">
                    <div className="field">
                      <label>Verify Admit Card QR Token</label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          value={qrToken}
                          onChange={(e) => setQrToken(e.target.value)}
                          placeholder="QR-SSRB26-..."
                          style={{ flex: 1 }}
                        />
                        <button className="btn secondary" onClick={() => callApi(`${API.allocation}/verify-qr/${qrToken}`)}>
                          Verify
                        </button>
                      </div>
                    </div>
                    <div className="field">
                      <label>Lookup Published Result (Roll No)</label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          value={rollNo}
                          onChange={(e) => setRollNo(e.target.value)}
                          placeholder="SSRB26-..."
                          style={{ flex: 1 }}
                        />
                        <button
                          className="btn"
                          onClick={() =>
                            callApi(`${API.scoring}/results/lookup/${rollNo}`, {
                              headers: { 'X-System-Time': virtualTime },
                            })
                          }
                        >
                          Lookup
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}

            {role === 'admin' && (
              <>
                <div className="card">
                  <h2>Exam Controller Operations</h2>
                  <h3>Virtual Clock & Publication Gate</h3>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                    <input value={virtualTime} onChange={(e) => setVirtualTime(e.target.value)} style={{ flex: 1 }} />
                    <button
                      className="btn"
                      onClick={() =>
                        callApi(`${API.identity}/system/time`, {
                          method: 'POST',
                          body: JSON.stringify({ systemTime: virtualTime }),
                        })
                      }
                    >
                      Set Virtual Clock
                    </button>
                    <button
                      className="btn secondary"
                      onClick={() =>
                        callApi(`${API.identity}/system/time`, {
                          method: 'POST',
                          body: JSON.stringify({ systemTime: null }),
                        })
                      }
                    >
                      Reset Clock
                    </button>
                  </div>

                  <h3>Allocation & Centre Cancellation</h3>
                  <div className="btn-row" style={{ marginBottom: 12 }}>
                    <button className="btn" onClick={() => callApi(`${API.allocation}/allocations/run`, { method: 'POST' })}>
                      Run Deterministic Allocation
                    </button>
                    <button className="btn secondary" onClick={() => callApi(`${API.allocation}/centres`)}>
                      List Centres & Capacities
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                    <input
                      value={centreCancelId}
                      onChange={(e) => setCentreCancelId(e.target.value)}
                      placeholder="Centre ID"
                      style={{ flex: 1 }}
                    />
                    <button
                      className="btn danger"
                      onClick={() => callApi(`${API.allocation}/centres/${centreCancelId}/cancel`, { method: 'POST' })}
                    >
                      Cancel Centre & Reallocate
                    </button>
                  </div>

                  <h3>Scoring, Publication & Merit Rebuild</h3>
                  <div className="btn-row">
                    <button
                      className="btn"
                      onClick={() =>
                        callApi(`${API.scoring}/results/compute`, {
                          method: 'POST',
                          body: JSON.stringify({ answerKeyVersion: 1, reason: 'Admin evaluation run' }),
                        })
                      }
                    >
                      Compute Merit List
                    </button>
                    <button
                      className="btn"
                      onClick={() =>
                        callApi(`${API.scoring}/results/publish`, {
                          method: 'POST',
                          body: JSON.stringify({ revisionNumber: 1, scheduledAt: virtualTime }),
                        })
                      }
                    >
                      Publish Revision 1 to Redis
                    </button>
                    <button
                      className="btn secondary"
                      onClick={() =>
                        callApi(`${API.scoring}/results/rebuild-merit`, {
                          method: 'POST',
                          body: JSON.stringify({ revisionNumber: 1 }),
                        })
                      }
                    >
                      Rebuild Merit from Event History
                    </button>
                  </div>
                </div>

                <div className="card">
                  <h2>Fault Injection & Vendor Telemetry</h2>
                  <div className="checkbox-row">
                    <label>
                      <input type="checkbox" checked={gwTimeout} onChange={(e) => setGwTimeout(e.target.checked)} />
                      Inject Payment Gateway Timeout (504)
                    </label>
                    <label>
                      <input type="checkbox" checked={deptDown} onChange={(e) => setDeptDown(e.target.checked)} />
                      Simulate {deptId} Webhook Outage (503)
                    </label>
                  </div>
                  <div className="btn-row">
                    <button
                      className="btn"
                      onClick={() =>
                        callApi(`${API.simulators}/faults`, {
                          method: 'POST',
                          body: JSON.stringify({
                            gateway: { timeout: gwTimeout },
                            department: { downDeptIds: deptDown ? [deptId] : [] },
                          }),
                        })
                      }
                    >
                      Apply Fault Switches
                    </button>
                    <button className="btn secondary" onClick={() => callApi(`${API.simulators}/faults/reset`, { method: 'POST' })}>
                      Reset All Faults
                    </button>
                    <button className="btn secondary" onClick={() => callApi(`${API.simulators}/admin/telemetry`)}>
                      Simulator Telemetry
                    </button>
                    <button className="btn secondary" onClick={() => callApi(`${API.notification}/notifications/stats`)}>
                      Notification Stats
                    </button>
                  </div>
                </div>
              </>
            )}

            {role === 'hub' && (
              <div className="card">
                <h2>Scanning Hub — OMR Ingestion & Attendance</h2>
                <div className="field" style={{ marginBottom: 12 }}>
                  <label>Target Roll Number</label>
                  <input value={rollNo} onChange={(e) => setRollNo(e.target.value)} />
                </div>
                <div className="btn-row">
                  <button className="btn" onClick={() => callApi(`${API.scoring}/omr/manual-review`)}>
                    Fetch Manual Review Queue
                  </button>
                  <button
                    className="btn danger"
                    onClick={() =>
                      callApi(`${API.scoring}/attendance`, {
                        method: 'POST',
                        body: JSON.stringify({
                          records: [{ rollNo, centreId: 'CTR-01', shiftNo: 1, present: false }],
                        }),
                      })
                    }
                  >
                    Flag {rollNo} Absent (Offline Attendance)
                  </button>
                </div>
              </div>
            )}

            {role === 'department' && (
              <div className="card">
                <h2>Recruiting Department Portal</h2>
                <div className="field" style={{ marginBottom: 12 }}>
                  <label>Department ID</label>
                  <select value={deptId} onChange={(e) => setDeptId(e.target.value)}>
                    <option value="DEPT_01">DEPT_01 (Revenue)</option>
                    <option value="DEPT_02">DEPT_02 (Home)</option>
                    <option value="DEPT_03">DEPT_03 (Health)</option>
                    <option value="DEPT_04">DEPT_04 (Education)</option>
                  </select>
                </div>
                <div className="btn-row">
                  <button className="btn" onClick={() => callApi(`${API.notification}/departments/${deptId}/webhooks`)}>
                    View Signed Webhook Deliveries
                  </button>
                  <button
                    className="btn secondary"
                    onClick={() => callApi(`${API.notification}/departments/${deptId}/replay`, { method: 'POST' })}
                  >
                    Replay Failed Webhooks
                  </button>
                </div>
              </div>
            )}
          </div>

          <aside className="inspector">
            <div className="inspector-header">
              <h3>Live API & Correlation Trace</h3>
              <span className={`badge ${trace.status >= 200 && trace.status < 300 ? 'ok' : 'err'}`}>
                HTTP {trace.status} • {trace.latencyMs} ms
              </span>
            </div>
            <div className="meta-line">
              <div>Endpoint: {trace.endpoint}</div>
              <div>X-Correlation-ID: {trace.correlationId}</div>
            </div>
            <pre className="json-pre">{JSON.stringify(trace.data, null, 2)}</pre>
          </aside>
        </div>
      </main>
    </div>
  );
}
