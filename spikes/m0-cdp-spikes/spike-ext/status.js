const form = document.getElementById('run-form');
const originAInput = document.getElementById('origin-a');
const originBInput = document.getElementById('origin-b');
const runBtn = document.getElementById('run-btn');
const reportOut = document.getElementById('report-output');
const manualList = document.getElementById('manual-list');

function renderManualChecks(manualChecks) {
  manualList.textContent = '';
  for (const check of manualChecks || []) {
    for (const step of check.procedure || []) {
      const li = document.createElement('li');
      li.textContent = step;
      manualList.appendChild(li);
    }
  }
}

function renderReport(report) {
  if (!report) {
    reportOut.textContent = 'No report recorded yet.';
    return;
  }
  reportOut.textContent = JSON.stringify(report, null, 2);
}

chrome.runtime.sendMessage({ type: 'get-last-report' }, (response) => {
  if (response?.ok) {
    renderReport(response.report);
    renderManualChecks(response.manualChecks);
  }
});

form.addEventListener('submit', (event) => {
  event.preventDefault();
  runBtn.disabled = true;
  reportOut.textContent = 'Running spikes...';

  chrome.runtime.sendMessage(
    {
      type: 'run-spikes',
      originA: originAInput.value.trim(),
      originB: originBInput.value.trim(),
    },
    (response) => {
      runBtn.disabled = false;
      if (!response) {
        reportOut.textContent = 'Error: No response from background service worker.';
        return;
      }
      if (!response.ok) {
        reportOut.textContent = `Error: ${response.error}`;
        return;
      }
      renderReport(response.report);
    }
  );
});
