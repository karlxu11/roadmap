"use client";

import { useEffect, useRef, useState } from "react";
import type { AdminRoadbookSummary } from "../worker/index";

type LibraryPage = { roadbooks: AdminRoadbookSummary[]; nextCursor: string | null };

export function AdminRoadbookLibrary({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [request, setRequest] = useState<{ cursor: string | null }>({ cursor: null });
  const [page, setPage] = useState<LibraryPage>({ roadbooks: [], nextCursor: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => modal?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function readPage() {
      const query = request.cursor ? "?" + new URLSearchParams({ cursor: request.cursor }) : "";
      try {
        const response = await fetch("/api/admin/roadbooks" + query, { cache: "no-store", signal: controller.signal });
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setPage({ roadbooks: [], nextCursor: null });
          setError("请使用管理员账号重新登录后查看。");
          return;
        }
        if (!response.ok) throw new Error();
        const data: LibraryPage = await response.json();
        if (controller.signal.aborted) return;
        setPage(previous => ({
          roadbooks: request.cursor ? [...previous.roadbooks, ...data.roadbooks] : data.roadbooks,
          nextCursor: data.nextCursor,
        }));
      } catch {
        if (!controller.signal.aborted) setError("暂时无法读取路书，请重试。");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void readPage();
    return () => controller.abort();
  }, [request]);

  function loadPage(cursor: string | null) {
    setError("");
    setLoading(true);
    setRequest({ cursor });
  }

  const groups = new Map<string, AdminRoadbookSummary[]>();
  for (const book of page.roadbooks) {
    const group = groups.get(book.ownerId);
    if (group) group.push(book);
    else groups.set(book.ownerId, [book]);
  }

  return (
    <dialog ref={dialog} className="modal-card admin-library-modal" aria-labelledby="admin-library-title" onCancel={onClose}>
      <div className="modal-head">
        <div>
          <h2 id="admin-library-title">全部路书</h2>
          {(!loading && !error || page.roadbooks.length > 0) && (
            <p className="admin-library-count">{page.nextCursor ? "已加载 " : ""}{page.roadbooks.length} 条云端路书 · {groups.size} 个账号</p>
          )}
        </div>
        <button className="modal-close" type="button" onClick={onClose} aria-label="关闭全部路书">×</button>
      </div>
      <div className="admin-library-list">
        {Array.from(groups, ([ownerId, books]) => (
          <section key={ownerId} className="admin-library-group">
            <h3>{books[0].username}</h3>
            {books.map(book => (
              <a className="roadbook-item" key={book.id} href={"/?" + new URLSearchParams({ adminRoadbook: book.id, ownerId })}>
                <span className="roadbook-item-copy">
                  <strong>{book.title}</strong>
                  <small>{[book.region, book.startDate, `${book.dayCount} 天`, `${book.stopCount} 个地点`].filter(Boolean).join(" · ")}</small>
                </span>
                <span className="roadbook-item-arrow" aria-hidden="true">查看 →</span>
              </a>
            ))}
          </section>
        ))}
        {loading && <p className="admin-library-message" role="status">正在读取路书…</p>}
        {error && <div className="admin-library-message" role="alert">{error} <button className="ghost-button" type="button" onClick={() => loadPage(page.roadbooks.length ? request.cursor : null)}>重新读取</button></div>}
        {!loading && !error && (
          page.nextCursor
            ? <button className="ghost-button admin-library-more" type="button" onClick={() => loadPage(page.nextCursor)}>加载更多</button>
            : !page.roadbooks.length && <p className="admin-library-message">还没有已保存到云端的路书。</p>
        )}
      </div>
    </dialog>
  );
}
