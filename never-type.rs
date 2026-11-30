fn get_version() -> Result<String, !> {
    Ok("1.100.1".to_string())
}

fn main() {
    let version = match get_version() {
        Ok(value) => value,
        Err(never) => match never {},
    };

    println!("{version}");
}
