// A tiny control add-in for bc_addin_event (control add-in design, 2026-12-07). The JS raises
// Ready on start; AL answers with Init. Echo sends its value back through Show; Fail raises an AL
// error. Nothing here writes to the database.
controladdin "MCP Echo AddIn"
{
    StartupScript = 'echo.js';
    RequestedHeight = 50;
    MinimumHeight = 50;
    HorizontalStretch = true;

    event Ready();
    event Echo(Value: Text);
    event Fail();
    procedure Init(Settings: JsonObject);
    procedure Show(Value: Text);
}
