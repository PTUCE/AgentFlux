/** Zugriffe: wer welche Karte geöffnet hat (die letzten 200). */
import { Avatar } from "../../components/Icon";
import { fmtTime, RefreshButton, State, Table, useAdmin } from "./common";
import type { AccessRow } from "./types";

export function AccessLog() {
  const { data, error, isLoading, isFetching, refetch } = useAdmin<AccessRow[]>("access", "admin.access.list", { limit: 200 });
  if (!data) return <State error={error} loading={isLoading} onRetry={() => void refetch()} />;
  return (
    <>
      <div className="sec-bar">
        <span className="muted small">Die letzten {data.length} Zugriffe</span>
        <span className="spacer" />
        <RefreshButton onClick={() => void refetch()} busy={isFetching} />
      </div>
      <Table label="Zugriffe" tall empty={data.length === 0} head={<tr><th>Zeit</th><th>Person</th><th>Art</th><th>Karte</th></tr>}>
        {data.map((a) => (
          <tr key={a.id}>
            <td className="nowrap">{fmtTime(a.createdAt)}</td>
            <td><span className="person"><Avatar name={a.user} size={26} />{a.user}</span></td>
            <td><span className="chip outline">{a.kind}</span></td>
            <td>{a.deal ?? <span className="muted">–</span>}</td>
          </tr>
        ))}
      </Table>
    </>
  );
}
