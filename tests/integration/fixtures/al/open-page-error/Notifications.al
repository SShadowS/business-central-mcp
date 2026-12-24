// AL notifications (Notification.Send): on open, from an action, from a field's OnValidate, from a
// hosted part, replaced under the same id, and recalled. The record is temporary: nothing is written.
page 50974 "MCP Notifications"
{
    PageType = Card;
    SourceTable = "MCP Probe Row";
    SourceTableTemporary = true;
    ApplicationArea = All;
    UsageCategory = None;
    Caption = 'MCP Notifications';

    layout
    {
        area(Content)
        {
            field(Entry; Entry)
            {
                ApplicationArea = All;
                Caption = 'Entry';
                trigger OnValidate()
                begin
                    Show(ValidateIdTok, 'PROBE: noticed ' + Entry + '.');
                end;
            }
            part(Part; "MCP Notification Part") { ApplicationArea = All; }
        }
    }

    actions
    {
        area(Processing)
        {
            action(Notify)
            {
                ApplicationArea = All;
                Caption = 'Notify';
                trigger OnAction()
                var
                    N: Notification;
                begin
                    N.Id := ActionIdTok;
                    N.Message := 'PROBE: from an action.';
                    N.AddAction('Say it', Codeunit::"MCP Notification Handler", 'SayIt');
                    N.Send();
                end;
            }
            action(Again)
            {
                ApplicationArea = All;
                Caption = 'Change';
                trigger OnAction()
                begin
                    Show(ActionIdTok, 'PROBE: changed.');
                end;
            }
            action(Recall)
            {
                ApplicationArea = All;
                Caption = 'Recall';
                trigger OnAction()
                var
                    N: Notification;
                begin
                    N.Id := ActionIdTok;
                    N.Recall();
                end;
            }
        }
    }

    trigger OnOpenPage()
    begin
        Show(OpenIdTok, 'PROBE: on open.');
    end;

    local procedure Show(Id: Guid; Txt: Text)
    var
        N: Notification;
    begin
        N.Id := Id;
        N.Message := Txt;
        N.Send();
    end;

    var
        Entry: Text[30];
        OpenIdTok: Label '{5d0c6a10-0000-4000-8000-000000000001}', Locked = true;
        ActionIdTok: Label '{5d0c6a10-0000-4000-8000-000000000002}', Locked = true;
        ValidateIdTok: Label '{5d0c6a10-0000-4000-8000-000000000003}', Locked = true;
}

page 50973 "MCP Notification Part"
{
    PageType = CardPart;
    SourceTable = "MCP Probe Row";
    SourceTableTemporary = true;
    Caption = 'MCP Notification Part';
    layout { area(Content) { field(Code; Rec.Code) { ApplicationArea = All; } } }

    trigger OnOpenPage()
    var
        N: Notification;
    begin
        N.Message := 'PROBE: from a part.';
        N.Send();
    end;
}

codeunit 50973 "MCP Notification Handler"
{
    procedure SayIt(N: Notification)
    begin
        Message('PROBE: said.');
    end;
}
