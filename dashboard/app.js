(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  let activeProject = null;
  let logSource = null;

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function statusPill(status) {
    const s = status || "idle";
    return `<span class="pill ${s}">${s}</span>`;
  }

  function closeLogStream() {
    if (logSource) {
      logSource.close();
      logSource = null;
    }
  }

  async function loadHealth() {
    const pill = $("status-pill");
    try {
      const data = await api("/api/health");
      pill.textContent = data.ok ? "API online" : "API error";
      pill.className = "pill ready";
    } catch {
      pill.textContent = "API offline";
      pill.className = "pill failed";
    }
  }

  async function loadProjects() {
    const { projects } = await api("/api/projects");
    const grid = $("projects-grid");
    const empty = $("empty-state");
    grid.innerHTML = "";
    empty.classList.toggle("hidden", projects.length > 0);

    for (const p of projects) {
      const card = document.createElement("article");
      card.className = "card";
      const depStatus = p.latestDeployment?.status || "none";
      card.innerHTML = `
        <div class="card-head">
          <div>
            <h3 class="card-title">${escapeHtml(p.name)}</h3>
            <div class="card-sub">${escapeHtml(p.slug)}.localhost:${location.port || "8000"}</div>
          </div>
          ${statusPill(depStatus)}
        </div>
        <div class="card-sub">${escapeHtml(p.repoUrl)}</div>
        <div class="row" style="justify-content:space-between;">
          <a class="link" href="${escapeHtml(p.url)}" target="_blank" rel="noreferrer" onclick="event.stopPropagation()">Open preview &nearr;</a>
          <span class="muted">${p.deploymentCount} deploy${p.deploymentCount === 1 ? "" : "s"}</span>
        </div>
      `;
      card.addEventListener("click", () => openProject(p.id));
      grid.appendChild(card);
    }
  }

  function escapeHtml(text) {
    return String(text || "").replace(/[&<>"']/g, ch => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[ch]));
  }

  function selectTab(name) {
    document.querySelectorAll(".tab").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.tab === name);
    });
    document.querySelectorAll(".tab-panel").forEach(panel => {
      panel.classList.toggle("hidden", panel.id !== `tab-${name}`);
    });
  }

  function streamLogs(deploymentId, initialStatus = "building") {
    closeLogStream();
    const out = $("log-output");
    const pill = $("log-status");
    const idLabel = $("log-dep-id");
    out.textContent = "";
    idLabel.textContent = deploymentId;
    pill.textContent = initialStatus;
    pill.className = `pill ${initialStatus}`;

    logSource = new EventSource(`/api/deployments/${encodeURIComponent(deploymentId)}/logs?stream=1`);
    logSource.onmessage = ev => {
      try {
        const payload = JSON.parse(ev.data);
        out.textContent += payload.line + "\n";
        out.scrollTop = out.scrollHeight;
      } catch { /* ignore */ }
    };
    logSource.addEventListener("end", ev => {
      try {
        const { status } = JSON.parse(ev.data);
        pill.textContent = status;
        pill.className = `pill ${status}`;
      } catch { /* ignore */ }
      closeLogStream();
      loadProjects();
      if (activeProject) refreshDeployments(activeProject.id);
    });
    logSource.onerror = () => {
      closeLogStream();
    };
  }

  async function refreshDeployments(projectId) {
    const { project, deployments } = await api(`/api/projects/${encodeURIComponent(projectId)}`);
    activeProject = project;
    const list = $("deployments-list");
    list.innerHTML = "";
    if (!deployments.length) {
      list.innerHTML = `<p class="muted">No deployments yet.</p>`;
      return;
    }
    for (const d of deployments) {
      const isActive = project.activeDeploymentId === d.id;
      const row = document.createElement("div");
      row.className = "list-item";
      row.innerHTML = `
        <div>
          <div class="row">
            <strong>${escapeHtml(d.id)}</strong>
            ${statusPill(d.status)}
            ${d.trigger ? `<span class="badge">${escapeHtml(d.trigger)}${d.commitSha ? ` · ${escapeHtml(d.commitSha)}` : ""}</span>` : ""}
            ${isActive ? `<span class="pill ready">active</span>` : ""}
          </div>
          <div class="muted">${new Date(d.createdAt).toLocaleString()}</div>
        </div>
        <div class="row">
          <button class="btn btn-ghost btn-view-log">Logs</button>
          ${d.status === "ready" && !isActive ? `<button class="btn btn-primary btn-rollback">Rollback</button>` : ""}
        </div>
      `;
      row.querySelector(".btn-view-log").addEventListener("click", () => {
        selectTab("logs");
        streamLogs(d.id, d.status);
      });
      const rb = row.querySelector(".btn-rollback");
      if (rb) {
        rb.addEventListener("click", async () => {
          await api(`/api/projects/${encodeURIComponent(project.id)}/rollback`, {
            method: "POST",
            body: JSON.stringify({ deploymentId: d.id })
          });
          await refreshDeployments(project.id);
          await loadProjects();
        });
      }
      list.appendChild(row);
    }
  }

  async function openProject(id) {
    const { project, deployments } = await api(`/api/projects/${encodeURIComponent(id)}`);
    activeProject = project;
    $("detail-title").textContent = project.name;
    $("detail-url").textContent = project.url;
    $("detail-url").href = project.url;
    $("env-textarea").value = Object.entries(project.env || {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    $("env-status").textContent = "";
    $("toggle-autodeploy").checked = project.autoDeploy !== false;
    $("webhook-url").value = `${location.origin}/api/webhooks/github`;
    $("git-last-sha").textContent = project.lastCommitSha
      ? `Last tracked commit: ${project.lastCommitSha.slice(0, 7)} (branch: ${project.branch})`
      : `Waiting for first commit check on branch "${project.branch}"…`;
    selectTab("logs");
    $("modal-detail").showModal();
    await refreshDeployments(project.id);
    if (deployments[0]) streamLogs(deployments[0].id, deployments[0].status);
    else $("log-output").textContent = "No deployments yet. Click Deploy to start.";
  }

  function updateProxyPreview() {
    const raw = $("proxy-url").value.trim();
    const ref = $("proxy-referer").value.trim();
    if (!raw) {
      $("proxy-result").value = "";
      return;
    }
    const params = new URLSearchParams({ url: raw });
    if (ref) params.set("referer", ref);
    $("proxy-result").value = `${location.origin}/proxy?${params.toString()}`;
  }

  // Event bindings
  document.querySelectorAll("[data-close]").forEach(btn => {
    btn.addEventListener("click", () => {
      closeLogStream();
      $(btn.dataset.close).close();
    });
  });
  document.querySelectorAll(".tab").forEach(btn => {
    btn.addEventListener("click", () => selectTab(btn.dataset.tab));
  });

  $("btn-new-project").addEventListener("click", () => {
    $("new-error").textContent = "";
    $("modal-new").showModal();
  });
  $("btn-empty-new").addEventListener("click", () => {
    $("new-error").textContent = "";
    $("modal-new").showModal();
  });
  $("btn-open-proxy").addEventListener("click", () => $("modal-proxy").showModal());
  $("proxy-url").addEventListener("input", updateProxyPreview);
  $("proxy-referer").addEventListener("input", updateProxyPreview);
  $("btn-copy-proxy").addEventListener("click", async () => {
    if (!$("proxy-result").value) return;
    await navigator.clipboard.writeText($("proxy-result").value).catch(() => {});
    $("btn-copy-proxy").textContent = "Copied!";
    setTimeout(() => { $("btn-copy-proxy").textContent = "Copy URL"; }, 1200);
  });

  $("form-new").addEventListener("submit", async ev => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    $("new-error").textContent = "";
    try {
      const { project, deployment } = await api("/api/projects", {
        method: "POST",
        body: JSON.stringify({
          name: fd.get("name"),
          slug: fd.get("slug"),
          repoUrl: fd.get("repoUrl"),
          branch: fd.get("branch"),
          installCommand: fd.get("installCommand"),
          buildCommand: fd.get("buildCommand"),
          outputDir: fd.get("outputDir"),
          autoDeploy: fd.get("autoDeploy") === "on",
          deployNow: true
        })
      });
      ev.target.reset();
      $("modal-new").close();
      await loadProjects();
      await openProject(project.id);
      if (deployment) streamLogs(deployment.id, deployment.status);
    } catch (err) {
      $("new-error").textContent = err.message;
    }
  });

  $("btn-redeploy").addEventListener("click", async () => {
    if (!activeProject) return;
    const { deployment } = await api(`/api/projects/${encodeURIComponent(activeProject.id)}/deploy`, { method: "POST" });
    selectTab("logs");
    streamLogs(deployment.id, deployment.status);
    await refreshDeployments(activeProject.id);
  });

  $("btn-delete-project").addEventListener("click", async () => {
    if (!activeProject) return;
    if (!confirm(`Delete project "${activeProject.name}" and all its deployments?`)) return;
    closeLogStream();
    await api(`/api/projects/${encodeURIComponent(activeProject.id)}`, { method: "DELETE" });
    activeProject = null;
    $("modal-detail").close();
    await loadProjects();
  });

  $("btn-save-env").addEventListener("click", async () => {
    if (!activeProject) return;
    const env = {};
    for (const line of $("env-textarea").value.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx <= 0) continue;
      env[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1);
    }
    try {
      await api(`/api/projects/${encodeURIComponent(activeProject.id)}/env`, {
        method: "PUT",
        body: JSON.stringify({ env })
      });
      $("env-status").textContent = `Saved ${Object.keys(env).length} var(s).`;
    } catch (err) {
      $("env-status").textContent = `Error: ${err.message}`;
    }
  });

  $("toggle-autodeploy").addEventListener("change", async ev => {
    if (!activeProject) return;
    await api(`/api/projects/${encodeURIComponent(activeProject.id)}/settings`, {
      method: "PUT",
      body: JSON.stringify({ autoDeploy: ev.target.checked })
    });
    activeProject.autoDeploy = ev.target.checked;
  });

  loadHealth();
  loadProjects();
  setInterval(loadProjects, 5000);
})();
