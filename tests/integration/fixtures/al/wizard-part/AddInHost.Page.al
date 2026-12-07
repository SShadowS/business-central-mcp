// Hosts "MCP Echo AddIn" (tests/integration/addin-event.test.ts). AL cannot call the add-in from
// OnOpenPage: BC 29 answers "The control add-in on control Echo ... has not been instantiated."
page 50996 "MCP AddIn Host"
{
    PageType = Card;
    Caption = 'MCP AddIn Host';
    UsageCategory = None;
    Editable = false;

    layout
    {
        area(Content)
        {
            group(General)
            {
                field(Status; StatusText)
                {
                    Caption = 'Status';
                    ApplicationArea = All;
                }
            }
            usercontrol(Echo; "MCP Echo AddIn")
            {
                ApplicationArea = All;

                trigger Ready()
                var
                    Settings: JsonObject;
                begin
                    Settings.Add('greeting', 'hello');
                    Settings.Add('n', 3);
                    CurrPage.Echo.Init(Settings);
                    StatusText := 'Ready';
                end;

                trigger Echo(Value: Text)
                begin
                    CurrPage.Echo.Show(Value);
                end;

                trigger Fail()
                begin
                    Error('Add-in fixture error');
                end;
            }
        }
    }

    trigger OnOpenPage()
    begin
        StatusText := 'Opened';
    end;

    var
        StatusText: Text;
}
