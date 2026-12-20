// Pages whose triggers raise an error or show a Message at points other than the page's own open:
// a drill-down, a lookup, a row selection, a record load, a hosted part, a wizard step. No page
// writes anything; "MCP Probe Row" stays empty.
table 50980 "MCP Probe Row"
{
    Caption = 'MCP Probe Row';
    DataClassification = SystemMetadata;
    LookupPageId = "MCP Lookup Error";

    fields
    {
        field(1; Code; Code[20]) { Caption = 'Code'; }
    }
    keys
    {
        key(PK; Code) { Clustered = true; }
    }
}

page 50982 "MCP Card Open Error"
{
    PageType = Card;
    SourceTable = "MCP Probe Row";
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Card Open Error';
    layout { area(Content) { field(Code; Rec.Code) { ApplicationArea = All; } } }
    trigger OnOpenPage()
    begin
        Error('PROBE: the card failed to open.');
    end;
}

// Its only row is temporary.
page 50978 "MCP Card Error List"
{
    PageType = List;
    SourceTable = "MCP Probe Row";
    SourceTableTemporary = true;
    CardPageId = "MCP Card Open Error";
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Card Error List';
    Editable = false;
    layout { area(Content) { repeater(R) { field(Code; Rec.Code) { ApplicationArea = All; } } } }
    actions
    {
        area(Processing)
        {
            action(ActionableError)
            {
                ApplicationArea = All;
                Caption = 'Actionable Error';
                trigger OnAction()
                var
                    Info: ErrorInfo;
                begin
                    Info.Message := 'PROBE: an error with a button.';
                    Info.AddNavigationAction('Show it');
                    Info.PageNo := Page::"MCP Card Error List";
                    Error(Info);
                end;
            }
        }
    }
    trigger OnOpenPage()
    begin
        Rec.Code := 'A';
        if Rec.Insert() then;
    end;
}

page 50976 "MCP Read Only Card"
{
    PageType = Card;
    SourceTable = Integer;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Read Only Card';
    Editable = false;
    layout { area(Content) { field(Number; Rec.Number) { ApplicationArea = All; } } }
}

page 50975 "MCP Close Message"
{
    PageType = Card;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Close Message';
    trigger OnClosePage()
    begin
        Message('PROBE: goodbye.');
    end;
}

page 50977 "MCP Close Error"
{
    PageType = Card;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Close Error';
    trigger OnQueryClosePage(CloseAction: Action): Boolean
    begin
        Error('PROBE: this page cannot close.');
    end;
}

report 50980 "MCP Init Message"
{
    ProcessingOnly = true;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Init Message';
    requestpage { layout { area(Content) { field(Dummy; Dummy) { ApplicationArea = All; Caption = 'Dummy'; } } } }
    trigger OnInitReport()
    begin
        Message('PROBE: the report says hello.');
    end;

    var
        Dummy: Boolean;
}

report 50981 "MCP Init Error"
{
    ProcessingOnly = true;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Init Error';
    trigger OnInitReport()
    begin
        Error('PROBE: the report cannot start.');
    end;
}

// Row 2 shows a Message when it becomes current, row 3 errors.
page 50983 "MCP Row Trigger List"
{
    PageType = List;
    SourceTable = Integer;
    SourceTableView = where(Number = filter(1 .. 3));
    CardPageId = "MCP Read Only Card";
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Row Trigger List';
    Editable = false;
    layout { area(Content) { repeater(R) { field(Number; Rec.Number) { ApplicationArea = All; } } } }
    trigger OnAfterGetCurrRecord()
    begin
        case Rec.Number of
            2: Message('PROBE: row 2 is current.');
            3: Error('PROBE: row 3 cannot be current.');
        end;
    end;
}

page 50984 "MCP Record Load Error"
{
    PageType = List;
    SourceTable = Integer;
    SourceTableView = where(Number = filter(1 .. 3));
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Record Load Error';
    Editable = false;
    layout { area(Content) { repeater(R) { field(Number; Rec.Number) { ApplicationArea = All; } } } }
    trigger OnAfterGetRecord()
    begin
        if Rec.Number = 2 then
            Error('PROBE: row 2 failed to load.');
    end;
}

page 50985 "MCP Part Message Host"
{
    PageType = Card;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Part Message Host';
    layout
    {
        area(Content)
        {
            group(General)
            {
                field(Picked; Picked) { ApplicationArea = All; Caption = 'Picked'; TableRelation = "MCP Probe Row"; }
            }
            part(Lines; "MCP Message Part") { ApplicationArea = All; }
        }
    }
    var
        Picked: Code[20];
}

page 50986 "MCP Message Part"
{
    PageType = ListPart;
    SourceTable = Integer;
    SourceTableView = where(Number = const(1));
    Caption = 'MCP Message Part';
    Editable = false;
    layout { area(Content) { repeater(R) { field(Number; Rec.Number) { ApplicationArea = All; } } } }
    trigger OnOpenPage()
    begin
        Message('PROBE: the part says hello.');
    end;
}

page 50987 "MCP Lookup Error"
{
    PageType = List;
    SourceTable = "MCP Probe Row";
    UsageCategory = None;
    Caption = 'MCP Lookup Error';
    Editable = false;
    layout { area(Content) { repeater(R) { field(Code; Rec.Code) { ApplicationArea = All; } } } }
    trigger OnOpenPage()
    begin
        Error('PROBE: the lookup failed to open.');
    end;
}

page 50988 "MCP Wizard Message"
{
    PageType = NavigatePage;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Wizard Message';
    layout { area(Content) { group(Step1) { InstructionalText = 'Step 1'; } } }
    actions
    {
        area(Processing)
        {
            action(Next)
            {
                ApplicationArea = All;
                Caption = 'Next';
                InFooterBar = true;
                Image = NextRecord;
                trigger OnAction()
                begin
                    Message('PROBE: the step says hello.');
                end;
            }
        }
    }
}

page 50989 "MCP Part Error Host"
{
    PageType = Card;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Part Error Host';
    layout { area(Content) { part(Lines; "MCP Card Open Error Part") { ApplicationArea = All; } } }
}

page 50979 "MCP Card Open Error Part"
{
    PageType = ListPart;
    SourceTable = Integer;
    SourceTableView = where(Number = const(1));
    Caption = 'MCP Card Open Error Part';
    Editable = false;
    layout { area(Content) { repeater(R) { field(Number; Rec.Number) { ApplicationArea = All; } } } }
    trigger OnOpenPage()
    begin
        Error('PROBE: the part failed to open.');
    end;
}
