import { useCallback, useEffect, useState } from "react";
import { Eye, RotateCcw, Search, Trash2 } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { EmptyState, ErrorState, LoadingState } from "../components/UI";
import { AdminModal, AdminStatusBadge } from "../components/AdminUI";
import { useAdminUi } from "../components/AdminLayout";
import { formatAdminDate } from "../adminUtils";

const ARCHIVE_ROLES = [
  { id: "staff", label: "Clinic Staff" },
  { id: "dentist", label: "Dentists" },
  { id: "patient", label: "Patients" },
  { id: "suspended", label: "Suspended" },
];

function categoryLabel(value) {
  const raw = String(value || "").toLowerCase();
  if (raw === "senior" || raw === "senior_citizen") return "Senior";
  if (raw === "pediatric" || raw === "pediatric_patient") return "Pediatric";
  if (raw === "pwd") return "PWD";
  if (raw === "regular" || raw === "regular_patient") return "Regular";
  return value ? String(value) : "Regular";
}

export function AdminArchivedPage() {
  const { pushToast, confirm } = useAdminUi();
  const [searchParams, setSearchParams] = useSearchParams();
  const [archiveRole, setArchiveRole] = useState(() => {
    const role = searchParams.get("role");
    return ARCHIVE_ROLES.some((item) => item.id === role) ? role : "staff";
  });
  const [data, setData] = useState(null);
  const [search, setSearch] = useState("");
  const [applied, setApplied] = useState("");
  const [error, setError] = useState("");
  const [detail, setDetail] = useState(null);
  const [actionBusyId, setActionBusyId] = useState("");

  const load = useCallback(async () => {
    try {
      setData(
        await api.getAdminArchivedRecords({
          search: applied,
          role: archiveRole,
          limit: 50,
        })
      );
      setError("");
    } catch (loadError) {
      setError(loadError.message);
    }
  }, [applied, archiveRole]);

  useEffect(() => {
    load();
  }, [load]);

  function selectArchiveRole(nextRole) {
    setArchiveRole(nextRole);
    setSearch("");
    setApplied("");
    setData(null);
    const next = new URLSearchParams(searchParams);
    next.set("role", nextRole);
    setSearchParams(next, { replace: true });
  }

  async function unsuspendUser(user) {
    if (actionBusyId) return;
    const name = user.fullName || user.email;
    const ok = await confirm({
      title: "Unsuspend Account",
      message: `Unsuspend ${name}? The account will be approved, removed from Archived Records, and returned to Manage Users → Patients → Approved. Patient records are kept.`,
      confirmLabel: "Unsuspend Account",
      tone: "primary",
    });
    if (!ok) return;
    setActionBusyId(`${user.id}:unsuspend`);
    try {
      const response = await api.updateAdminAccountLifecycle(user.id, "unsuspend");
      pushToast(response.message || `${name} was unsuspended and approved.`);
      if (detail?.id === user.id) setDetail(null);
      await load();
    } catch (unsuspendError) {
      pushToast(unsuspendError.message || "Unable to unsuspend this account.", "error");
    } finally {
      setActionBusyId("");
    }
  }

  async function restoreUser(user) {
    if (actionBusyId) return;
    const name = user.fullName || user.email;
    const isPatient = archiveRole === "patient";
    const isDentist = archiveRole === "dentist";
    const title = isPatient
      ? "Restore Patient Account"
      : isDentist
        ? "Restore Dentist Account"
        : "Restore Staff Account";
    const destination = isPatient
      ? "active Patient Records section"
      : isDentist
        ? "active Dentists category in Manage User"
        : "active Clinic Staff category in Manage User";
    const staysSuspended = String(user.originalStatus || user.status || "").toLowerCase() === "suspended";
    const ok = await confirm({
      title: staysSuspended ? "Restore and approve" : title,
      message: staysSuspended
        ? `Restore ${name}? The account will be approved, removed from Archived Records, and returned to Manage Users → Patients → Approved.`
        : `Are you sure you want to restore this ${
            isPatient ? "patient" : isDentist ? "dentist" : "clinic staff"
          } account? The account will be moved back to the ${destination}.`,
      confirmLabel: staysSuspended ? "Restore and approve" : "Restore Account",
      tone: "primary",
    });
    if (!ok) return;
    setActionBusyId(`${user.id}:restore`);
    try {
      const response = await api.updateAdminAccountLifecycle(user.id, "restore");
      pushToast(response.message || `${name} was restored to the active list.`);
      if (detail?.id === user.id) setDetail(null);
      await load();
    } catch (restoreError) {
      pushToast(restoreError.message || "Unable to restore this account.", "error");
    } finally {
      setActionBusyId("");
    }
  }

  async function deleteUserPermanently(user) {
    if (actionBusyId) return;
    const name = user.fullName || user.email;
    const patientId = user.patientId ? ` Patient ID ${user.patientId}.` : "";
    const ok = await confirm({
      title: "Permanently delete account",
      message: `Permanently delete ${name} (${user.email || "no email"})?${patientId} This cannot be undone. The login is removed so the email can be used to register again. Clinical treatment history stays in clinic records.`,
      confirmLabel: "Delete permanently",
      tone: "danger",
    });
    if (!ok) return;
    setActionBusyId(`${user.id}:purge`);
    try {
      const response = await api.permanentlyDeleteAdminArchived(user.id);
      pushToast(response.message || `${name} was permanently deleted.`);
      if (detail?.id === user.id) setDetail(null);
      await load();
    } catch (deleteError) {
      pushToast(deleteError.message || "Unable to permanently delete this account.", "error");
    } finally {
      setActionBusyId("");
    }
  }

  if (error && !data) return <ErrorState message={error} onRetry={load} />;
  if (!data) return <LoadingState label="Loading archived records…" />;

  const heading =
    archiveRole === "staff"
      ? "Archived Clinic Staff"
      : archiveRole === "dentist"
        ? "Archived Dentists"
        : archiveRole === "suspended"
          ? "Suspended Patients"
          : "Archived Patients";
  const records = data.records || [];

  return (
    <div className="admin-page">
      <section className="admin-panel">
        <div className="admin-panel__heading">
          <div>
            <span className="eyebrow">Archive Records</span>
            <h2>{heading}</h2>
            <p>
              {archiveRole === "suspended"
                ? "Suspended patient accounts are listed here. Unsuspend approves the account and returns it to Manage Users → Patients → Approved. Restore does the same for a suspended patient."
                : "Restore moves the account back to Manage Users. Restoring a suspended patient also approves it. Permanent delete cannot be undone."}
            </p>
          </div>
        </div>

        <div className="admin-tabs" role="tablist" aria-label="Archived records by category">
          {ARCHIVE_ROLES.map((item) => (
            <button
              key={item.id}
              role="tab"
              aria-selected={archiveRole === item.id}
              className={`admin-tab ${archiveRole === item.id ? "is-active" : ""}`}
              onClick={() => selectArchiveRole(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <form
          className="admin-toolbar"
          onSubmit={(event) => {
            event.preventDefault();
            setApplied(search);
          }}
        >
          <label className="admin-search">
            <Search size={17} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={
                archiveRole === "suspended"
                  ? "Search suspended patients by name, email, or Patient ID"
                  : archiveRole === "patient"
                    ? "Search archived patients by name, email, or Patient ID"
                    : `Search archived ${archiveRole} accounts`
              }
            />
          </label>
          <button className="button button--secondary button--compact">Filter</button>
        </form>

        {records.length ? (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  {archiveRole === "patient" || archiveRole === "suspended" ? <th>Patient ID</th> : null}
                  <th>Name</th>
                  {archiveRole === "suspended" ? <th>Email</th> : archiveRole === "patient" ? <th>Category</th> : <th>Email</th>}
                  {archiveRole === "suspended" ? <th>Suspension date</th> : <th>Original Status</th>}
                  {archiveRole === "suspended" ? null : <th>Archived Date</th>}
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {records.map((user) => (
                  <tr key={user.id}>
                    {archiveRole === "patient" || archiveRole === "suspended" ? (
                      <td><code>{user.patientId || user.id}</code></td>
                    ) : null}
                    <td><strong>{user.fullName}</strong></td>
                    {archiveRole === "suspended" ? (
                      <td>{user.email || "—"}</td>
                    ) : archiveRole === "patient" ? (
                      <td>{categoryLabel(user.patientCategory)}</td>
                    ) : (
                      <td>{user.email}</td>
                    )}
                    {archiveRole === "suspended" ? (
                      <td>{formatAdminDate(user.suspensionDate || user.archivedAt)}</td>
                    ) : (
                      <td><AdminStatusBadge status={user.originalStatus || user.status} /></td>
                    )}
                    {archiveRole === "suspended" ? null : <td>{formatAdminDate(user.archivedAt)}</td>}
                    <td>
                      <div className="admin-row-actions">
                        <button className="button button--secondary button--compact" onClick={() => setDetail(user)}>
                          <Eye size={14} /> View
                        </button>
                        {archiveRole === "suspended" ? (
                          <button
                            className="button button--primary button--compact"
                            disabled={Boolean(actionBusyId)}
                            onClick={() => unsuspendUser(user)}
                          >
                            Unsuspend Account
                          </button>
                        ) : null}
                        <button
                          className="button button--primary button--compact"
                          disabled={Boolean(actionBusyId)}
                          onClick={() => restoreUser(user)}
                        >
                          <RotateCcw size={14} /> Restore
                        </button>
                        <button
                          className="button button--danger button--compact"
                          disabled={Boolean(actionBusyId)}
                          onClick={() => deleteUserPermanently(user)}
                        >
                          <Trash2 size={14} /> Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            title={
              archiveRole === "suspended"
                ? "No suspended patients"
                : archiveRole === "patient"
                  ? "No archived patients"
                  : archiveRole === "dentist"
                    ? "No archived dentists"
                    : "No archived clinic staff"
            }
            detail="Archived accounts in this category will appear here."
          />
        )}
      </section>

      {detail ? (
        <AdminModal title="Archived record" onClose={() => setDetail(null)}>
          <div className="admin-detail-grid">
            <p><small>Name</small><strong>{detail.fullName}</strong></p>
            {detail.patientId ? <p><small>Patient ID</small><strong>{detail.patientId}</strong></p> : null}
            <p><small>System ID</small><strong>{detail.id}</strong></p>
            <p><small>Email</small><strong>{detail.email}</strong></p>
            <p><small>Phone</small><strong>{detail.phone || "—"}</strong></p>
            <p><small>Role</small><strong className="capitalize">{detail.role}</strong></p>
            {detail.patientCategory ? (
              <p><small>Category</small><strong>{categoryLabel(detail.patientCategory)}</strong></p>
            ) : null}
            <p><small>Original status</small><strong className="capitalize">{detail.originalStatus || detail.status}</strong></p>
            <p><small>Suspension date</small><strong>{formatAdminDate(detail.suspensionDate || detail.archivedAt)}</strong></p>
          </div>
        </AdminModal>
      ) : null}
    </div>
  );
}
