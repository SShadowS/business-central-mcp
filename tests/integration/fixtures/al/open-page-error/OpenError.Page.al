// #105: BC answers OpenForm with an ownerless error dialog instead of the page.
page 50980 "MCP Open Error"
{
    PageType = List;
    SourceTable = Integer;
    SourceTableView = where(Number = const(1));
    ApplicationArea = All;
    UsageCategory = Administration;
    Caption = 'MCP Open Error';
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
        Error('PROBE: OnOpenPage failed on purpose.');
    end;
}
