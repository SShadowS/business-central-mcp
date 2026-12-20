// #105: the page opens, and its OnOpenPage shows a Message.
page 50981 "MCP Open Message"
{
    PageType = List;
    SourceTable = Integer;
    SourceTableView = where(Number = const(1));
    ApplicationArea = All;
    UsageCategory = Administration;
    Caption = 'MCP Open Message';
    Editable = false;

    layout
    {
        area(Content)
        {
            repeater(R) { field(Number; Rec.Number) { ApplicationArea = All; } }
        }
    }

    trigger OnOpenPage()
    begin
        Message('PROBE: OnOpenPage says hello.');
    end;
}
