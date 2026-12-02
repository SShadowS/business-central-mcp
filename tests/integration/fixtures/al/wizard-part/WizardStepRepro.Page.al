// Repro for a NavigatePage whose step groups are bound to Boolean page variables that Next/Back
// set and then CurrPage.Update(): step 3 holds an editable variable field with a custom OnLookup,
// and Next refuses to leave step 3 while it is empty (reported 2026-12-02 against BC 29.0).
page 50993 "MCP Wizard Step Repro"
{
    PageType = NavigatePage;
    SourceTable = "Bank Account";
    ApplicationArea = All;
    UsageCategory = Administration;
    Caption = 'MCP Wizard Step Repro';

    layout
    {
        area(Content)
        {
            group(Step1)
            {
                Visible = Step1Visible;
                InstructionalText = 'Step 1';
            }
            group(Step2)
            {
                Visible = Step2Visible;
                part(Accounts; "MCP Wizard Part Repro List") { ApplicationArea = All; }
            }
            group(Step3)
            {
                Visible = Step3Visible;
                field(SystemCode; SystemCode)
                {
                    ApplicationArea = All;
                    Caption = 'Bank System';
                    Lookup = true;
                    trigger OnLookup(var Text: Text): Boolean
                    begin
                        SystemCode := 'PICKED';
                    end;
                }
            }
            group(Step4)
            {
                Visible = Step4Visible;
                InstructionalText = 'Done';
                field(PickedCode; SystemCode) { ApplicationArea = All; Caption = 'Picked System'; Editable = false; }
            }
        }
    }

    actions
    {
        area(Processing)
        {
            action(Back) { ApplicationArea = All; Caption = 'Back'; InFooterBar = true; Image = PreviousRecord; trigger OnAction() begin Go(-1); end; }
            action(Next) { ApplicationArea = All; Caption = 'Next'; InFooterBar = true; Image = NextRecord; trigger OnAction() begin Go(1); end; }
        }
    }

    trigger OnOpenPage()
    begin
        Step := 1;
        Show();
    end;

    local procedure Go(Delta: Integer)
    begin
        if (Delta > 0) and (Step = 3) and (SystemCode = '') then
            Error('You must select a bank system before you can continue.');
        if (Step + Delta < 1) or (Step + Delta > 4) then
            exit;
        Step += Delta;
        Show();
    end;

    local procedure Show()
    begin
        Step1Visible := Step = 1;
        Step2Visible := Step = 2;
        Step3Visible := Step = 3;
        Step4Visible := Step = 4;
        CurrPage.Update(false);
    end;

    var
        Step: Integer;
        Step1Visible, Step2Visible, Step3Visible, Step4Visible : Boolean;
        SystemCode: Code[30];
}
