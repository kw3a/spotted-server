// Offer registration form: dynamic problems/entries, live validation and submit state.

const MAX_PROBLEMS = 5;
const MIN_PROBLEMS = 1;
const MIN_ENTRIES = 1;

const form = () => document.getElementById("offer-form-container");
const problemsContainer = () => document.getElementById("problems-container");

let attemptedSubmit = false;
let isDirty = false;
let isSubmitting = false;

/* ---------- Naming (json-enc-custom builds the JSON from these names) ---------- */

function updateInputNames() {
  const problems = problemsContainer().querySelectorAll(".problem");
  problems.forEach((problem, pIndex) => {
    problem.querySelector(".problem-index").textContent = pIndex + 1;
    problem.querySelectorAll("[data-field]").forEach((field) => {
      if (!field.closest(".entry")) field.name = `problems[${pIndex}][${field.dataset.field}]`;
    });

    problem.querySelectorAll(".entry-group").forEach((group) => {
      const kind = group.dataset.kind;
      const entries = group.querySelectorAll(".entry");
      entries.forEach((entry, eIndex) => {
        entry.querySelector(".entry-label").textContent = `${group.dataset.label} ${eIndex + 1}`;
        entry.querySelectorAll("[data-field]").forEach((field) => {
          field.name = `problems[${pIndex}][${kind}][${eIndex}][${field.dataset.field}]`;
        });
        entry.querySelector(".delete-entry").disabled = entries.length <= MIN_ENTRIES;
        entry.querySelector(".delete-entry").classList.toggle("invisible", entries.length <= MIN_ENTRIES);
      });
      group.querySelector(".entry-count").textContent = `${entries.length}/${group.dataset.max}`;
      group.querySelector(".add-entry").disabled = entries.length >= Number(group.dataset.max);
    });

    const deleteBtn = problem.querySelector(".delete-problem");
    deleteBtn.classList.toggle("invisible", problems.length <= MIN_PROBLEMS);
  });

  document.getElementById("add-problem").disabled = problems.length >= MAX_PROBLEMS;
  document.getElementById("problem-count").textContent = `${problems.length}/${MAX_PROBLEMS}`;
  updateSummary();
}

/* ---------- Problems ---------- */

function newEntry() {
  const entry = document.getElementById("tpl-entry").content.firstElementChild.cloneNode(true);
  setupFields(entry);
  return entry;
}

function newProblem() {
  const problem = document.getElementById("tpl-problem").content.firstElementChild.cloneNode(true);
  problem.querySelectorAll(".entry-group .entries").forEach((entries) => entries.appendChild(newEntry()));
  setupFields(problem);
  return problem;
}

function handleAddProblem(event) {
  event.preventDefault();
  const container = problemsContainer();
  if (container.children.length >= MAX_PROBLEMS) {
    showToast(`No puedes agregar más de ${MAX_PROBLEMS} problemas.`);
    return;
  }
  const problem = newProblem();
  if (event.isTrusted) container.querySelectorAll(".problem").forEach((p) => setProblemOpen(p, false));
  container.appendChild(problem);
  updateInputNames();
  if (event.isTrusted) {
    isDirty = true;
    problem.scrollIntoView({ behavior: "smooth", block: "start" });
    problem.querySelector("[data-field='title']").focus({ preventScroll: true });
  }
}

function hasContent(element) {
  return Array.from(element.querySelectorAll("input[type='text'], textarea")).some((f) => f.value.trim() !== "");
}

function handleDeleteProblem(event) {
  event.preventDefault();
  const problem = event.target.closest(".problem");
  if (problemsContainer().children.length <= MIN_PROBLEMS) {
    showToast("Debe haber al menos 1 problema.");
    return;
  }
  const index = problem.querySelector(".problem-index").textContent;
  if (hasContent(problem) && !confirm(`¿Eliminar el problema ${index}? Se perderá todo su contenido.`)) return;
  problem.remove();
  updateInputNames();
}

function toggleProblem(event, forceOpen) {
  event.stopPropagation();
  const problem = event.target.closest(".problem");
  const open = forceOpen ?? isCollapsed(problem);
  setProblemOpen(problem, open);
  if (!open) keepHeaderInView(problem);
}

// Clicking anywhere on the header (except its input and buttons) toggles the problem.
function onProblemHeaderClick(event) {
  if (event.target.closest("input, button, textarea")) return;
  toggleProblem(event);
}

function isCollapsed(problem) {
  return problem.querySelector(".problem-body").classList.contains("hidden");
}

function setProblemOpen(problem, open) {
  const body = problem.querySelector(".problem-body");
  const toggle = problem.querySelector(".toggle-problem");
  body.classList.toggle("hidden", !open);
  problem.querySelector(".problem-header").classList.toggle("border-b", open);
  toggle.setAttribute("aria-expanded", String(open));
  toggle.title = open ? "Contraer" : "Expandir";
  problem.querySelector(".chevron").classList.toggle("-rotate-90", !open);
  const summary = problem.querySelector(".problem-summary");
  summary.textContent = open ? "" : problemSummary(problem);
  summary.classList.toggle("hidden", open);
}

function problemSummary(problem) {
  const count = (kind) => problem.querySelectorAll(`.entry-group[data-kind='${kind}'] .entry`).length;
  const value = (field) => problem.querySelector(`[data-field='${field}']`).value;
  const tcs = count("test_cases");
  const exs = count("examples");
  return `${tcs} ${tcs === 1 ? "caso" : "casos"} · ${exs} ${exs === 1 ? "ejemplo" : "ejemplos"} · ` +
    `${value("time_limit")} ms · ${value("memory_limit")} MB`;
}

// After collapsing, the content below shrinks; bring the collapsed header back into view.
function keepHeaderInView(problem) {
  let scroller = problem.parentElement;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) {
    scroller = scroller.parentElement;
  }
  if (!scroller) return;
  const top = problem.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  if (top < 0) scroller.scrollTop += top - 16;
}

/* ---------- Test cases / examples ---------- */

function handleAddEntry(event) {
  event.preventDefault();
  const group = event.target.closest(".entry-group");
  const entries = group.querySelector(".entries");
  if (entries.children.length >= Number(group.dataset.max)) {
    showToast(`No puedes agregar más de ${group.dataset.max} elementos.`);
    return;
  }
  const entry = newEntry();
  entries.appendChild(entry);
  updateInputNames();
  isDirty = true;
  entry.querySelector("textarea").focus();
}

function handleDeleteEntry(event) {
  event.preventDefault();
  const entries = event.target.closest(".entries");
  if (entries.children.length <= MIN_ENTRIES) return;
  event.target.closest(".entry").remove();
  updateInputNames();
}

/* ---------- Ranges, counters, auto-grow ---------- */

function updateRangeValue(slider) {
  const output = slider.parentElement.querySelector(".range-value");
  if (output) output.textContent = slider.value;
}

function updateCharCount(field) {
  const counter = field.closest(".field")?.querySelector(".char-count");
  if (!counter) return;
  const len = field.value.trim().length;
  const min = Number(field.dataset.min || 0);
  const max = Number(field.dataset.max || 0);
  counter.textContent = min > 1 && len < min ? `${len}/${max} · mín. ${min}` : `${len}/${max}`;
}

function autoGrow(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight + 2}px`;
}

function setupFields(root) {
  root.querySelectorAll("[data-min]").forEach((field) => {
    updateCharCount(field);
    field.addEventListener("input", () => {
      updateCharCount(field);
      if (attemptedSubmit || field.getAttribute("aria-invalid") === "true") validateTextField(field);
    });
    field.addEventListener("blur", () => {
      if (field.value.trim() !== "") validateTextField(field);
    });
  });
  root.querySelectorAll("textarea.auto-grow").forEach((t) => t.addEventListener("input", () => autoGrow(t)));
}

/* ---------- Languages & summary ---------- */

function languageBoxes() {
  return Array.from(document.querySelectorAll("input[name='quiz[languages]']"));
}

function onLanguageChange() {
  isDirty = true;
  const boxes = languageBoxes();
  document.getElementById("toggle-languages").textContent = boxes.every((b) => b.checked)
    ? "Quitar todos"
    : "Seleccionar todos";
  if (attemptedSubmit) validateLanguages();
  updateSummary();
}

function toggleAllLanguages() {
  const boxes = languageBoxes();
  const selectAll = !boxes.every((b) => b.checked);
  boxes.forEach((b) => (b.checked = selectAll));
  onLanguageChange();
}

function updateSummary() {
  const summary = document.getElementById("offer-summary");
  if (!summary) return;
  const problems = problemsContainer().children.length;
  const languages = languageBoxes().filter((b) => b.checked).length;
  const duration = document.getElementById("f-duration").value;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  summary.textContent = `${plural(problems, "problema", "problemas")} · ${plural(languages, "lenguaje", "lenguajes")} · ${duration} min`;
}

/* ---------- Validation ---------- */

function setError(field, errorElement, message) {
  if (errorElement) errorElement.textContent = message;
  if (field) {
    field.setAttribute("aria-invalid", message ? "true" : "false");
    field.classList.toggle("field-invalid", Boolean(message));
  }
  return !message;
}

function validateTextField(field) {
  const value = field.value.trim();
  const min = Number(field.dataset.min || 0);
  const max = Number(field.dataset.max || 0);
  let message = "";
  if (value.length === 0) {
    message = "Este campo es obligatorio.";
  } else if (min && value.length < min) {
    message = `Faltan ${min - value.length} caracteres (mínimo ${min}).`;
  } else if (max && value.length > max) {
    message = `Máximo ${max} caracteres.`;
  }
  return setError(field, field.closest(".field").querySelector(".field-error"), message);
}

function validateWage() {
  const minInput = document.getElementById("f-min-wage");
  const maxInput = document.getElementById("f-max-wage");
  const errorElement = document.getElementById("f-wage-error");
  const min = minInput.value.trim() === "" ? NaN : Number(minInput.value);
  const max = maxInput.value.trim() === "" ? NaN : Number(maxInput.value);
  let message = "";
  let culprit = null;
  if (isNaN(min) || isNaN(max)) {
    message = "Ingresa el salario mínimo y el máximo.";
    culprit = [isNaN(min) && minInput, isNaN(max) && maxInput];
  } else if (min < 0 || max < 0) {
    message = "El salario no puede ser negativo.";
    culprit = [min < 0 && minInput, max < 0 && maxInput];
  } else if (min > max) {
    message = "El salario mínimo no puede ser mayor que el máximo.";
    culprit = [minInput, maxInput];
  }
  const culprits = culprit || [];
  [minInput, maxInput].forEach((i) => setError(i, null, culprits.includes(i) ? message : ""));
  errorElement.textContent = message;
  return !message;
}

function validateLanguages() {
  const anyChecked = languageBoxes().some((b) => b.checked);
  document.getElementById("f-languages-error").textContent = anyChecked ? "" : "Selecciona al menos un lenguaje.";
  return anyChecked;
}

function validateForm() {
  let valid = true;
  document.querySelectorAll("#offer-form-container [data-min]").forEach((field) => {
    if (!validateTextField(field)) valid = false;
  });
  if (!validateWage()) valid = false;
  if (!validateLanguages()) valid = false;
  return valid;
}

function focusFirstError() {
  problemsContainer().querySelectorAll(".problem").forEach((problem) => {
    if (problem.querySelector("[aria-invalid='true']")) setProblemOpen(problem, true);
  });
  const firstInvalid = document.querySelector("#offer-form-container [aria-invalid='true']");
  const target = firstInvalid || document.querySelector("#f-languages-error:not(:empty)")?.closest("fieldset");
  if (!target) return;
  const problem = target.closest(".problem");
  if (problem) setProblemOpen(problem, true);
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  if (firstInvalid) firstInvalid.focus({ preventScroll: true });
}

/* ---------- Submit ---------- */

function setSubmitting(submitting) {
  isSubmitting = submitting;
  const btn = document.getElementById("submit-offer-btn");
  btn.disabled = submitting;
  btn.querySelector(".submit-spinner").classList.toggle("hidden", !submitting);
  btn.querySelector(".submit-label").textContent = submitting ? "Publicando…" : "Publicar oferta";
}

function submitForm(evt) {
  evt.preventDefault();
  if (isSubmitting) return;
  attemptedSubmit = true;
  if (!validateForm()) {
    const count = document.querySelectorAll("#offer-form-container [aria-invalid='true']").length
      + (validateLanguages() ? 0 : 1);
    showToast(count === 1 ? "Hay 1 campo por corregir." : `Hay ${count} campos por corregir.`);
    focusFirstError();
    return;
  }
  setSubmitting(true);
  htmx.trigger("#offer-form-container", "evtsubmitoffer");
}

/* ---------- Toast ---------- */

function showToast(message, kind = "error") {
  const toastContainer = document.getElementById("toast");
  const toast = document.createElement("div");
  toast.setAttribute("role", "alert");
  toast.className =
    "flex max-w-sm items-center gap-3 rounded-lg px-4 py-3 text-sm shadow-sm transition-opacity duration-300 opacity-0 border bg-gray-800 " +
    (kind === "error" ? "border-red-400/50 text-red-300" : "border-green-400/50 text-green-400");

  const img = document.createElement("img");
  img.width = 18;
  img.height = 18;
  img.src = kind === "error" ? "/public/cancel.svg" : "/public/check.svg";
  img.alt = "";
  toast.appendChild(img);

  const text = document.createElement("p");
  text.textContent = message;
  toast.appendChild(text);

  toastContainer.appendChild(toast);
  requestAnimationFrame(() => toast.classList.remove("opacity-0"));
  setTimeout(() => {
    toast.classList.add("opacity-0");
    setTimeout(() => toast.remove(), 300);
  }, 5000);
}

/* ---------- Init ---------- */

document.addEventListener("DOMContentLoaded", () => {
  const f = form();
  setupFields(f);
  handleAddProblem(new Event("init"));

  f.addEventListener("input", () => (isDirty = true));
  f.querySelectorAll("#f-min-wage, #f-max-wage").forEach((i) =>
    i.addEventListener("input", () => attemptedSubmit && validateWage()),
  );

  f.addEventListener("htmx:afterRequest", (e) => {
    if (e.detail.successful) {
      isDirty = false; // HX-Redirect follows
      return;
    }
    setSubmitting(false);
    const xhr = e.detail.xhr;
    showToast(xhr && xhr.responseText ? xhr.responseText.trim() : "No se pudo conectar con el servidor. Intenta de nuevo.");
  });

  window.addEventListener("beforeunload", (e) => {
    if (isDirty && !isSubmitting) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  updateSummary();
});
