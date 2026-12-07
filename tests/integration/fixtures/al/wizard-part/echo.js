window.Init = function (settings) {
  document.body.textContent = JSON.stringify(settings);
};
window.Show = function (value) {
  document.body.textContent = value;
};
Microsoft.Dynamics.NAV.InvokeExtensibilityMethod('Ready', []);
