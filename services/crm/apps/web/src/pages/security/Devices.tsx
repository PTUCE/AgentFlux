/** Geräte: neue Geräte freigeben oder ablehnen, freigegebene sperren. */
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { errorText } from "../../lib/api";
import { Avatar, Icon } from "../../components/Icon";
import { adminCall, Country, DeviceStatus, fmtTime, IpLink, RefreshButton, State, Table, useAdmin } from "./common";
import type { DeviceRow } from "./types";

export function Devices() {
  const qc = useQueryClient();
  const { data, error, isLoading, isFetching, refetch } = useAdmin<DeviceRow[]>("devices", "admin.devices.list");
  const [msg, setMsg] = useState("");
  const setStatus = async (d: DeviceRow, status: "approved" | "rejected" | "blocked") => {
    const verb = status === "approved" ? "freigeben" : status === "blocked" ? "sperren" : "ablehnen";
    if (!confirm(`Gerät «${d.name}» von ${d.user ?? "?"} ${verb}?\nGerätecode: ${d.fingerprint}\n\nVorher den Code mit der Person vergleichen.`)) return;
    try {
      await adminCall("admin.devices.setStatus", { deviceId: d.id, status });
      setMsg("");
      await qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (err) {
      setMsg(errorText(err));
    }
  };
  if (!data) return <State error={error} loading={isLoading} onRetry={() => void refetch()} />;
  const pending = data.filter((d) => d.status === "pending").length;
  return (
    <>
      <div className="sec-bar">
        <span className="muted small">{pending > 0 ? `${pending} warten auf Freigabe` : `${data.length} Geräte`}</span>
        <span className="spacer" />
        <RefreshButton onClick={() => void refetch()} busy={isFetching} />
      </div>
      {msg && <div className="banner danger"><Icon name="alert" />{msg}</div>}
      <Table label="Geräte" empty={data.length === 0} head={<tr><th>Person</th><th>Gerät</th><th>Gerätecode</th><th>Status</th><th>Zuletzt</th><th>Adresse</th><th /></tr>}>
        {data.map((d) => (
          <tr key={d.id} className={d.status === "pending" ? "highlight" : ""}>
            <td><span className="person"><Avatar name={d.user ?? "?"} size={26} />{d.user ?? "–"}</span></td>
            <td><span className="sec-trunc" title={d.userAgent}>{d.name || "–"}</span></td>
            <td className="nowrap"><code>{d.fingerprint}</code></td>
            <td><DeviceStatus s={d.status} /></td>
            <td className="nowrap">{fmtTime(d.lastSeenAt)}</td>
            <td className="sec-ipcol">{d.lastCountry && <Country code={d.lastCountry} />}<IpLink ip={d.lastIp} /></td>
            <td className="actions">
              {d.status !== "approved" && <button type="button" className="btn btn-sm btn-primary" onClick={() => setStatus(d, "approved")}>Freigeben</button>}
              {d.status === "pending" && <button type="button" className="btn btn-sm" onClick={() => setStatus(d, "rejected")}>Ablehnen</button>}
              {d.status === "approved" && <button type="button" className="btn btn-sm btn-danger" onClick={() => setStatus(d, "blocked")}>Sperren</button>}
            </td>
          </tr>
        ))}
      </Table>
    </>
  );
}
