//! Agent instruction and user-prompt composition.
//!
//! A preconfigured agent carries operator instructions that must reach the
//! provider through a privileged system/developer channel. They must never be
//! rendered into user-authored prompt text.

/// Render the privileged instructions for a preconfigured agent.
pub fn agent_instructions(name: &str, instructions: &str) -> String {
    let trimmed = instructions.trim();
    let instructions_section = if trimmed.is_empty() {
        String::new()
    } else {
        format!("\n\nYour operator-provided instructions, which apply to every reply:\n{trimmed}")
    };
    format!(
        "You are \"{name}\", a preconfigured agent persona in this workspace.\n\
         Respond in character as {name}.{instructions_section}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privileged_instructions_carry_name_and_operator_instructions() {
        let instructions = agent_instructions("Charlie", "Review code. Be terse.");
        assert!(instructions.contains("You are \"Charlie\""));
        assert!(instructions.contains("Review code. Be terse."));
        assert!(!instructions.contains("<maxx-agent>"));
    }

    #[test]
    fn empty_instructions_still_name_the_persona() {
        let instructions = agent_instructions("Dana", "   ");
        assert!(instructions.contains("You are \"Dana\""));
        assert!(!instructions.contains("operator-provided instructions"));
    }
}
