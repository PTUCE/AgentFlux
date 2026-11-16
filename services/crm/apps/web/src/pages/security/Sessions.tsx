/** Sitzungen: wer gerade angemeldet ist; fremde Sitzungen lassen sich beenden. */
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { errorText } from "../../lib/api";
import { Avatar, Icon } from "../../components/Icon";
import { adminCall, fmtTime, IpLink, RefreshButton, State, Table, useAdmin } from "./common";
import type { SessionRow } from "./types";

export function Sessions() {
  const qc = useQueryClient();
  const { data, error, isLoading, isFetching, refetch } = useAdmin<SessionRow[]>("sessions", "admin.sessions.list");
  const [msg, setMsg] = useState("");
  const end = async (s: SessionRow) => {
    try {
      await adminCall("admin.sessions.end", { ref: s.ref });
      setMsg("");
      await qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (err) {
      setMsg(errorText(err));
    }
  };
  if (!data) return <State error={error} loading={isLoading} onRetry={() => void refetch()} />;
  return (
    <>
      <div className="sec-bar">
        <span className="muted small">{data.length} laufend</span>
        <span className="spacer" />
        <RefreshButton onClick={() => void refetch()} busy={isFetching} />
      </div>
      {msg && <div className="banner danger"><Icon name="alert" />{msg}</div>}
      <Table label="Sitzungen" empty={data.length === 0} head={<tr><th>Person</th><th>Gerät</th><th>Seit</th><th>Zuletzt aktiv</th><th>Adresse</th><th /></tr>}>
        {data.map((s) => (
          <tr key={s.ref}>
            <td><span className="person"><Avatar name={s.user} size={26} />{s.user}</span></td>
            <td>{s.device}</td>
            <td className="nowrap">{fmtTime(s.createdAt)}</td>
            <td className="nowrap">{fmtTime(s.lastActiveAt)}</td>
            <td className="sec-ipcol"><IpLink ip={s.ip} /></td>
            <td className="actions">{s.current ? <span className="chip petrol">diese Sitzung</span> : <button type="button" className="btn btn-sm btn-danger" onClick={() => end(s)}>Beenden</button>}</td>
          </tr>
        ))}
      </Table>
    </>
  );
}
